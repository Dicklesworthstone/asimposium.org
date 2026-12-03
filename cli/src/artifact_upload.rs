//! Private artifact transfer over the Worker's bounded, authenticated part protocol.
//! Status pins immutable part receipts; completion detects later storage loss.
//! No R2 capability is followed, stored or printed, and a local file is
//! snapshotted before any write. Confirmed missing parts get one targeted repair.

use crate::{Cli, CliOutput, FetchError, Fetched, enrollment, input_error, pop, protocol};
use serde_json::{Value, json};
use std::{io::Read, path::PathBuf, sync::Arc};

const PART_BYTES: usize = 5 * 1024 * 1024;
const MAX_BYTES: usize = 4 * PART_BYTES;
const RESPONSE_BYTES: u64 = 64 * 1024;
const SCHEMA: &str =
    include_str!("../../packages/contracts/generated/artifact-uploads.schema.json");

#[derive(Debug, Clone, Copy, clap::ValueEnum)]
pub enum Encoding {
    Text,
    LakeArchive,
}

impl Encoding {
    fn name(self) -> &'static str {
        match self {
            Self::Text => "text",
            Self::LakeArchive => "lake-archive",
        }
    }

    fn maximum(self) -> usize {
        match self {
            Self::Text => PART_BYTES,
            Self::LakeArchive => MAX_BYTES,
        }
    }
}

#[derive(Debug, clap::Args)]
pub struct UploadArgs {
    /// Owned live session with upload-artifacts permission.
    pub session: String,
    /// Regular file: text up to 5 MiB, lake-archive up to 20 MiB.
    #[arg(long, value_name = "FILE")]
    pub file: PathBuf,
    #[arg(long, value_enum)]
    pub encoding: Encoding,
    /// Retain this key and the unchanged file for retries of this upload.
    #[arg(long, value_name = "KEY")]
    pub idempotency_key: String,
    /// Explicit JSON output; successful private status is always printed as JSON.
    #[arg(long)]
    pub json: bool,
}

#[derive(Debug, clap::Args)]
pub struct ResumeArgs {
    /// Upload ID from artifact list/status or an earlier transfer.
    pub upload_id: String,
    /// The exact original file; its whole-object and acknowledged-part hashes must match.
    #[arg(long, value_name = "FILE")]
    pub file: PathBuf,
    /// Retain this key for unchanged retries of this recovery operation.
    #[arg(long, value_name = "KEY")]
    pub idempotency_key: String,
    /// Explicitly recover authorization into a new live session on the same problem.
    #[arg(long, requires = "expected_generation", value_name = "SESSION")]
    pub session: Option<String>,
    /// Exact recovery generation from artifact status; retain it for unchanged retries.
    #[arg(long, requires = "session", value_name = "GENERATION")]
    pub expected_generation: Option<u64>,
    /// Explicit JSON output; successful private status is always printed as JSON.
    #[arg(long)]
    pub json: bool,
}

#[derive(Clone, Copy)]
pub(crate) enum Transfer<'a> {
    Upload(&'a UploadArgs),
    Resume(&'a ResumeArgs),
}

struct Prepared {
    bytes: Vec<u8>,
    digest: String,
    key: String,
    declaration: Option<Value>,
    upload_id: Option<String>,
    recovery: Option<Value>,
}

#[derive(Debug)]
struct Request {
    method: &'static str,
    path: String,
    key: Option<String>,
    body: Vec<u8>,
    content_type: &'static str,
}

impl Request {
    fn get(path: String) -> Self {
        Self {
            method: "GET",
            path,
            key: None,
            body: Vec::new(),
            content_type: "application/json",
        }
    }

    fn json(path: String, key: String, body: &Value) -> Self {
        Self {
            method: "POST",
            path,
            key: Some(key),
            body: body.to_string().into_bytes(),
            content_type: "application/json",
        }
    }
}

#[derive(Debug)]
enum TransferError {
    Input(&'static str),
    Response(&'static str),
    Http(FetchError),
}

impl From<FetchError> for TransferError {
    fn from(error: FetchError) -> Self {
        Self::Http(error)
    }
}

fn check(slice: &str, value: &Value) -> Result<(), TransferError> {
    let verdict = crate::validate::validate_document(
        "artifact-uploads",
        SCHEMA,
        Some(slice),
        &value.to_string(),
        false,
    )
    .map_err(|_| TransferError::Response("The bundled artifact contract is unavailable."))?;
    if !verdict.valid {
        return Err(TransferError::Response(
            "The Worker returned an invalid artifact contract; no response body was printed.",
        ));
    }
    Ok(())
}

fn parse(slice: &str, fetched: Fetched) -> Result<Value, TransferError> {
    if !(200..300).contains(&fetched.status) {
        return Err(FetchError::Status(fetched.status).into());
    }
    if fetched.body.len() as u64 > RESPONSE_BYTES {
        return Err(TransferError::Response(
            "The artifact response exceeded its byte limit.",
        ));
    }
    let value = serde_json::from_str(&fetched.body)
        .map_err(|_| TransferError::Response("The artifact response was not valid JSON."))?;
    check(slice, &value)?;
    Ok(value)
}

fn missing_part_repair(fetched: &Fetched) -> Option<Value> {
    if fetched.status != 503 || fetched.body.len() as u64 > RESPONSE_BYTES {
        return None;
    }
    let problem: Value = serde_json::from_str(&fetched.body).ok()?;
    if problem["code"].as_str() != Some("ARTIFACT_PARTS_MISSING") {
        return None;
    }
    check("parts_missing_problem", &problem).ok()?;
    Some(problem["artifact_part_repair"].clone())
}

fn prepare(transfer: Transfer<'_>) -> Result<Prepared, TransferError> {
    let (file, key, maximum) = match &transfer {
        Transfer::Upload(args) => (&args.file, &args.idempotency_key, args.encoding.maximum()),
        Transfer::Resume(args) => (&args.file, &args.idempotency_key, MAX_BYTES),
    };
    check("idempotency_key", &json!(key)).map_err(|_| {
        TransferError::Input(
            "--idempotency-key must contain 1–128 ASCII letters, digits, '.', '_', ':', or '-'.",
        )
    })?;
    let (upload_id, recovery) = match &transfer {
        Transfer::Resume(args) => {
            crate::artifacts::validate_id(&args.upload_id).map_err(|_| {
                TransferError::Input("Use the AU- upload ID from artifact list or status.")
            })?;
            let recovery = match (&args.session, args.expected_generation) {
                (Some(session), Some(generation)) => {
                    let value = json!({"session_id": session, "expected_generation": generation});
                    check("resume_request", &value).map_err(|_| TransferError::Input(
                        "Supply a valid --session and exact --expected-generation from artifact status.",
                    ))?;
                    Some(value)
                }
                (None, None) => None,
                _ => {
                    return Err(TransferError::Input(
                        "--session and --expected-generation must be supplied together.",
                    ));
                }
            };
            (Some(args.upload_id.clone()), recovery)
        }
        Transfer::Upload(args) => {
            check(
                "declare_request",
                &json!({
                    "session_id": args.session, "sha256": "0".repeat(64),
                    "size_bytes": 1, "encoding": args.encoding.name(),
                }),
            )
            .map_err(|_| {
                TransferError::Input("Supply a canonical owned session ID and artifact encoding.")
            })?;
            (None, None)
        }
    };
    let metadata = std::fs::symlink_metadata(file).map_err(|_| {
        TransferError::Input("Cannot inspect --file; supply an accessible regular artifact file.")
    })?;
    if !metadata.is_file() || metadata.len() == 0 || metadata.len() > maximum as u64 {
        return Err(TransferError::Input(
            "--file must be nonempty and regular; text is limited to 5 MiB and lake-archive to 20 MiB.",
        ));
    }
    let opened = std::fs::File::open(file)
        .map_err(|_| TransferError::Input("Cannot open --file; check its permissions."))?;
    if !opened.metadata().is_ok_and(|metadata| metadata.is_file()) {
        return Err(TransferError::Input(
            "--file must be a regular artifact file.",
        ));
    }
    let mut bytes = Vec::new();
    opened
        .take(maximum as u64 + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| TransferError::Input("Cannot read --file within the artifact byte limit."))?;
    if bytes.is_empty() || bytes.len() > maximum {
        return Err(TransferError::Input(
            "Artifact bytes are empty or exceed the selected encoding's byte limit.",
        ));
    }
    if let Ok(text) = std::str::from_utf8(&bytes)
        && !crate::scrub::scan_body_for_secrets(text).is_empty()
    {
        return Err(TransferError::Input(
            "Artifact text contains credential or personal-address findings. Run asimp scrub --mode artifact and deliberately prepare a safe file before uploading.",
        ));
    }
    let digest = crate::validate::sha256_hex(&bytes);
    let declaration = if let Transfer::Upload(args) = transfer {
        if matches!(args.encoding, Encoding::Text) && std::str::from_utf8(&bytes).is_err() {
            return Err(TransferError::Input(
                "Text artifacts must contain valid UTF-8.",
            ));
        }
        Some(
            json!({"session_id": args.session, "encoding": args.encoding.name(),
            "sha256": digest, "size_bytes": bytes.len()}),
        )
    } else {
        None
    };
    Ok(Prepared {
        bytes,
        digest,
        key: key.clone(),
        declaration,
        upload_id,
        recovery,
    })
}

impl Prepared {
    fn phase_key(&self, upload: &str, phase: &str, generation: u64) -> String {
        // Fixed-size keys retain the exact user key without exposing it in receipts.
        let material = json!([
            "artifact-private-parts-v1",
            self.key,
            upload,
            phase,
            generation
        ]);
        format!(
            "asimp-artifact-{}",
            crate::validate::sha256_hex(material.to_string().as_bytes())
        )
    }

    fn manifest(&self, value: &Value, upload: &str) -> Result<(), TransferError> {
        if value["upload_id"] != upload
            || value["sha256"] != self.digest
            || value["size_bytes"].as_u64() != Some(self.bytes.len() as u64)
            || value["storage"] != "private"
            || self
                .declaration
                .as_ref()
                .is_some_and(|declaration| declaration["encoding"] != value["encoding"])
            || (value["encoding"] == "text"
                && (self.bytes.len() > PART_BYTES || std::str::from_utf8(&self.bytes).is_err()))
        {
            return Err(TransferError::Response(
                "The local file or upload identity does not match the immutable artifact manifest; transfer stopped.",
            ));
        }
        Ok(())
    }

    fn status(
        &self,
        upload: &str,
        send: &mut impl FnMut(Request) -> Result<Fetched, FetchError>,
    ) -> Result<Value, TransferError> {
        let status = parse(
            "status_response",
            send(Request::get(format!("/v1/artifacts/{upload}")))?,
        )?;
        self.manifest(&status, upload)?;
        if status["state"] == "verified"
            && status["content_path"] != format!("/v1/artifacts/{upload}/content")
        {
            return Err(TransferError::Response(
                "The artifact content path does not match this upload.",
            ));
        }
        if status["recovery"].is_object()
            && status["recovery"]["resume_path"] != format!("/v1/artifacts/{upload}/resume")
        {
            return Err(TransferError::Response(
                "The artifact recovery path does not match this upload.",
            ));
        }
        Ok(status)
    }

    fn progress(&self, status: &Value, upload: &str) -> Result<Vec<usize>, TransferError> {
        let progress = &status["resumable"];
        let total = self.bytes.len().div_ceil(PART_BYTES);
        if progress["total_parts"].as_u64() != Some(total as u64) {
            return Err(TransferError::Response(
                "Artifact part count disagrees with its immutable size.",
            ));
        }
        let mut seen = [false; 4];
        let mut remaining = Vec::new();
        for (field, acknowledged) in [("uploaded_parts", true), ("remaining_parts", false)] {
            let parts = progress[field].as_array().ok_or(TransferError::Response(
                "Artifact part progress is missing.",
            ))?;
            for part in parts {
                let number = part["part_number"].as_u64().unwrap_or(0) as usize;
                if number == 0 || number > total || seen[number - 1] {
                    return Err(TransferError::Response(
                        "Artifact part progress contains duplicate or invalid parts.",
                    ));
                }
                seen[number - 1] = true;
                let offset = (number - 1) * PART_BYTES;
                let end = (offset + PART_BYTES).min(self.bytes.len());
                if part["offset"].as_u64() != Some(offset as u64)
                    || part["size_bytes"].as_u64() != Some((end - offset) as u64)
                    || (acknowledged
                        && part["sha256"] != crate::validate::sha256_hex(&self.bytes[offset..end]))
                    || (!acknowledged
                        && part["path"] != format!("/v1/artifacts/{upload}/parts/{number}"))
                {
                    return Err(TransferError::Response(
                        "Acknowledged artifact bytes or remaining part paths do not match the original file.",
                    ));
                }
                if !acknowledged {
                    remaining.push(number);
                }
            }
        }
        if !seen[..total].iter().all(|seen| *seen) {
            return Err(TransferError::Response(
                "Artifact progress does not account for every part.",
            ));
        }
        remaining.sort_unstable();
        Ok(remaining)
    }

    fn repair_parts(
        &self,
        repair: &Value,
        status: &Value,
        upload: &str,
        generation: u64,
    ) -> Result<Vec<usize>, TransferError> {
        if repair["upload_id"] != upload
            || repair["sha256"] != self.digest
            || repair["authorization_generation"].as_u64() != Some(generation)
            || status["authorization"]["generation"].as_u64() != Some(generation)
            || !self.progress(status, upload)?.is_empty()
        {
            return Err(TransferError::Response(
                "Artifact repair does not match the current upload, authorization or acknowledged bytes.",
            ));
        }
        let total = self.bytes.len().div_ceil(PART_BYTES);
        let mut seen = [false; 4];
        let mut parts = Vec::new();
        for part in repair["missing_parts"]
            .as_array()
            .ok_or(TransferError::Response(
                "Artifact repair has no bounded part list.",
            ))?
        {
            let number = part.as_u64().unwrap_or(0) as usize;
            if number == 0 || number > total || seen[number - 1] {
                return Err(TransferError::Response(
                    "Artifact repair names an invalid or repeated part.",
                ));
            }
            seen[number - 1] = true;
            parts.push(number);
        }
        if parts.is_empty() || parts.len() > 4 {
            return Err(TransferError::Response(
                "Artifact repair has no bounded part list.",
            ));
        }
        parts.sort_unstable();
        Ok(parts)
    }

    fn put_part(
        &self,
        upload: &str,
        number: usize,
        generation: u64,
        already_acknowledged: bool,
        send: &mut impl FnMut(Request) -> Result<Fetched, FetchError>,
    ) -> Result<Value, TransferError> {
        let offset = (number - 1) * PART_BYTES;
        let end = (offset + PART_BYTES).min(self.bytes.len());
        let result = send(Request {
            method: "PUT",
            path: format!("/v1/artifacts/{upload}/parts/{number}"),
            key: Some(self.phase_key(upload, &format!("part-{number}"), generation)),
            body: self.bytes[offset..end].to_vec(),
            content_type: "application/octet-stream",
        });
        match result {
            Ok(fetched) => {
                let part = parse("uploaded_part", fetched)?;
                if part["part_number"].as_u64() != Some(number as u64)
                    || part["offset"].as_u64() != Some(offset as u64)
                    || part["size_bytes"].as_u64() != Some((end - offset) as u64)
                    || part["sha256"] != crate::validate::sha256_hex(&self.bytes[offset..end])
                {
                    return Err(TransferError::Response(
                        "Artifact part receipt does not match the sent bytes.",
                    ));
                }
            }
            Err(error) if ambiguous(&error) => {
                let status = self.status(upload, send)?;
                if status["state"] == "verified" {
                    return Ok(status);
                }
                require_pending(&status)?;
                // An old acknowledgment cannot prove that a repair arrived.
                // Stop after this one reconciliation instead of resending or
                // treating the historical receipt as a fresh storage success.
                if already_acknowledged || self.progress(&status, upload)?.contains(&number) {
                    return Err(error.into());
                }
                return Ok(status);
            }
            Err(error) => return Err(error.into()),
        }
        let status = self.status(upload, send)?;
        if status["state"] == "verified" {
            return Ok(status);
        }
        require_pending(&status)?;
        if status["authorization"]["generation"].as_u64().unwrap_or(0) != generation
            || self.progress(&status, upload)?.contains(&number)
        {
            return Err(TransferError::Response(
                "Artifact authorization or part progress changed; inspect status before retrying.",
            ));
        }
        Ok(status)
    }

    fn finish(
        &mut self,
        send: &mut impl FnMut(Request) -> Result<Fetched, FetchError>,
    ) -> Result<Value, TransferError> {
        if let Some(declaration) = &self.declaration {
            let receipt = parse(
                "declare_response",
                send(Request::json(
                    "/v1/artifacts".to_owned(),
                    self.key.clone(),
                    declaration,
                ))?,
            )?;
            let upload = receipt["upload_id"]
                .as_str()
                .ok_or(TransferError::Response(
                    "Artifact receipt has no upload ID.",
                ))?
                .to_owned();
            self.manifest(&receipt, &upload)?;
            for (field, suffix) in [
                ("status_path", ""),
                ("complete_path", "/complete"),
                ("renew_path", "/renew"),
            ] {
                if receipt[field] != format!("/v1/artifacts/{upload}{suffix}") {
                    return Err(TransferError::Response(
                        "Artifact receipt paths do not match the declared upload.",
                    ));
                }
            }
            self.upload_id = Some(upload);
        }
        let upload = self
            .upload_id
            .clone()
            .ok_or(TransferError::Input("Supply an upload ID to resume."))?;
        let mut status = self.status(&upload, send)?;
        if status["state"] == "verified" {
            return Ok(status);
        }
        require_pending(&status)?;
        if let Some(recovery) = &self.recovery {
            let generation = recovery["expected_generation"].as_u64().unwrap_or(0);
            let receipt = parse(
                "resume_response",
                send(Request::json(
                    format!("/v1/artifacts/{upload}/resume"),
                    self.phase_key(&upload, "resume", generation),
                    recovery,
                ))?,
            )?;
            if receipt["upload_id"] != upload
                || receipt["session_id"] != recovery["session_id"]
                || receipt["generation"].as_u64() != Some(generation + 1)
                || receipt["status_path"] != format!("/v1/artifacts/{upload}")
            {
                return Err(TransferError::Response(
                    "Artifact recovery receipt does not match the requested authorization.",
                ));
            }
            status = self.status(&upload, send)?;
            if status["state"] == "verified" {
                return Ok(status);
            }
            require_pending(&status)?;
            if status["authorization"]["generation"] != receipt["generation"]
                || status["authorization"]["session_id"] != receipt["session_id"]
            {
                return Err(TransferError::Response(
                    "Artifact authorization changed; inspect artifact status before resuming.",
                ));
            }
        }
        let generation = status["authorization"]["generation"].as_u64().unwrap_or(0);
        if status.get("resumable").is_none() {
            let receipt = parse(
                "status_response",
                send(Request::json(
                    format!("/v1/artifacts/{upload}/resumable"),
                    self.phase_key(&upload, "resumable", generation),
                    &json!({}),
                ))?,
            )?;
            self.manifest(&receipt, &upload)?;
            status = self.status(&upload, send)?;
        }
        require_pending(&status)?;
        let pending = self.progress(&status, &upload)?;
        // At most four PUTs, each followed by one authoritative status read.
        // An ambiguous PUT is reconciled once, never blindly repeated.
        for number in pending {
            let current = self.progress(&status, &upload)?;
            if !current.contains(&number) {
                continue;
            }
            status = self.put_part(&upload, number, generation, false, send)?;
            if status["state"] == "verified" {
                return Ok(status);
            }
        }
        if !self.progress(&status, &upload)?.is_empty() {
            return Err(TransferError::Response(
                "Artifact parts changed during transfer; inspect status before retrying.",
            ));
        }
        let mut completion = send(Request::json(
            format!("/v1/artifacts/{upload}/complete"),
            self.phase_key(&upload, "complete", generation),
            &json!({}),
        ));
        if let Some(repair) = completion.as_ref().ok().and_then(missing_part_repair) {
            status = self.status(&upload, send)?;
            if status["state"] == "verified" {
                return Ok(status);
            }
            require_pending(&status)?;
            let parts = self.repair_parts(&repair, &status, &upload, generation)?;
            // One server-targeted pass, at most four exact slices. A generic
            // outage never reaches this path, and a second repair refusal is
            // returned to the caller rather than creating a retry loop.
            for number in parts {
                status = self.put_part(&upload, number, generation, true, send)?;
                if status["state"] == "verified" {
                    return Ok(status);
                }
            }
            completion = send(Request::json(
                format!("/v1/artifacts/{upload}/complete"),
                self.phase_key(&upload, "complete", generation),
                &json!({}),
            ));
        }
        match completion {
            Ok(fetched) => {
                self.manifest(&parse("status_response", fetched)?, &upload)?;
            }
            Err(error) if ambiguous(&error) => {
                status = self.status(&upload, send)?;
                if status["state"] == "verified" {
                    return Ok(status);
                }
                return Err(error.into());
            }
            Err(error) => return Err(error.into()),
        }
        status = self.status(&upload, send)?;
        if status["state"] != "verified" {
            return Err(TransferError::Response(
                "Artifact completion is not verified; inspect status before retrying.",
            ));
        }
        Ok(status)
    }
}

fn require_pending(status: &Value) -> Result<(), TransferError> {
    if status["state"] != "presigned" {
        return Err(TransferError::Response(
            "This upload is expired or quarantined; inspect artifact status. No replacement upload was created.",
        ));
    }
    Ok(())
}

fn ambiguous(error: &FetchError) -> bool {
    matches!(
        error,
        FetchError::Network
            | FetchError::InvalidUtf8
            | FetchError::BodyTooLarge { .. }
            | FetchError::Status(409 | 500..=599)
    )
}

fn output(
    prepared: &mut Prepared,
    send: &mut impl FnMut(Request) -> Result<Fetched, FetchError>,
) -> CliOutput {
    match prepared.finish(send) {
        Ok(status) => CliOutput {
            exit_code: 0,
            stdout: format!("{status}\n"),
            stderr: String::new(),
        },
        Err(error) => failure(error, prepared.upload_id.as_deref()),
    }
}

fn failure(error: TransferError, upload: Option<&str>) -> CliOutput {
    let (exit_code, message) = match error {
        TransferError::Input(message) => return input_error(message),
        TransferError::Response(message) => (2, message.to_owned()),
        TransferError::Http(FetchError::Status(status)) => (
            1,
            format!("Artifact transfer returned HTTP {status}; the response body was not printed."),
        ),
        TransferError::Http(FetchError::ProtocolMismatch(mismatch)) => {
            (2, mismatch.render_stderr())
        }
        TransferError::Http(_) => (
            2,
            "Artifact transfer stopped after a network or bounded response read failure."
                .to_owned(),
        ),
    };
    let recovery = upload.map_or_else(
        || "If declaration was accepted, recover its ID with asimp artifact list. Otherwise retry the unchanged upload with the SAME --idempotency-key within its 24-hour deadline.".to_owned(),
        |id| format!("Upload: {id}. Read asimp artifact status {id}, then resume with the same file and retained --idempotency-key. After session or credential replacement, use --session and the exact --expected-generation from status."),
    );
    CliOutput {
        exit_code,
        stdout: String::new(),
        stderr: format!("asimp: {message}\n{recovery}\n"),
    }
}

fn request_http(
    agent: &ureq::Agent,
    url: &str,
    token: &str,
    key: Option<&pop::PopKey>,
    version: &str,
    request: &Request,
) -> Result<(Fetched, Option<protocol::DeprecationNotice>), FetchError> {
    let authorization = format!("Bearer {token}");
    let mut outgoing = agent
        .request(request.method, url)
        .set("authorization", &authorization)
        .set(protocol::PROTOCOL_VERSION_HEADER, version);
    if let Some(idempotency_key) = &request.key {
        outgoing = outgoing
            .set("idempotency-key", idempotency_key)
            .set("content-type", request.content_type);
    }
    if let Some(key) = key {
        let signed = key
            .sign_request_now(
                request.method,
                url,
                &authorization,
                request.key.as_ref().map(|_| request.body.as_slice()),
                crate::now_unix_secs(),
            )
            .map_err(|_| FetchError::Network)?;
        outgoing = outgoing
            .set("signature-input", &signed.signature_input)
            .set("signature", &signed.signature);
        if let Some(digest) = &signed.content_digest {
            outgoing = outgoing.set("content-digest", digest);
        }
    }
    let result = if request.key.is_some() {
        outgoing.send_bytes(&request.body)
    } else {
        outgoing.call()
    };
    let result = match result {
        Err(ureq::Error::Status(503, response))
            if request.method == "POST" && request.path.ends_with("/complete") =>
        {
            // This teaching response can authorize another bounded write.
            // Inspect its protocol before consuming headers, but preserve the
            // old body-free behavior for an unrelated storage outage.
            let inspected = protocol::inspect_success_headers(
                version,
                response.header(protocol::PROTOCOL_VERSION_HEADER),
                response.header("deprecation"),
                response.header("sunset"),
                response.header("link"),
            );
            let fetched = Fetched {
                status: 503,
                body: crate::read_capped_at(response.into_reader(), RESPONSE_BYTES)?,
            };
            if missing_part_repair(&fetched).is_none() {
                return Err(FetchError::Status(503));
            }
            return Ok((fetched, inspected.map_err(FetchError::ProtocolMismatch)?));
        }
        result => result,
    };
    let response = result.map_err(|error| match error {
        ureq::Error::Status(status, response) => {
            if status == 400 {
                let mut bytes = Vec::new();
                let _ = response
                    .into_reader()
                    .take(16 * 1024)
                    .read_to_end(&mut bytes);
                if let Some(mismatch) = protocol::parse_unsupported_version_problem(
                    version,
                    status,
                    std::str::from_utf8(&bytes).ok(),
                ) {
                    return FetchError::ProtocolMismatch(mismatch);
                }
            }
            FetchError::Status(status)
        }
        _ => FetchError::Network,
    })?;
    let status = response.status();
    if !(200..300).contains(&status) {
        return Err(FetchError::Status(status));
    }
    let notice = protocol::inspect_success_headers(
        version,
        response.header(protocol::PROTOCOL_VERSION_HEADER),
        response.header("deprecation"),
        response.header("sunset"),
        response.header("link"),
    )
    .map_err(FetchError::ProtocolMismatch)?;
    Ok((
        Fetched {
            status,
            body: crate::read_capped_at(response.into_reader(), RESPONSE_BYTES)?,
        },
        notice,
    ))
}

pub(crate) fn run(cli: &Cli, transfer: Transfer<'_>) -> CliOutput {
    let mut prepared = match prepare(transfer) {
        Ok(prepared) => prepared,
        Err(error) => return failure(error, None),
    };
    let origin = match crate::resolve_origin(cli.origin.as_ref()) {
        Ok(origin) => origin,
        Err(message) => return input_error(&message),
    };
    let version = match protocol::resolve_protocol_version(cli.protocol_version.as_ref()) {
        Ok(version) => version,
        Err(message) => return input_error(&message),
    };
    let configured = match std::env::var("ASIMP_TOKEN") {
        Err(std::env::VarError::NotPresent) => match enrollment::stored_token(cli) {
            Ok(Some(token)) => Ok(token),
            Ok(None) => Err(std::env::VarError::NotPresent),
            Err(message) => return input_error(message),
        },
        value => value,
    };
    let token = match crate::token_for_command(&cli.command, || configured) {
        Ok(Some(token)) => token,
        _ => {
            return input_error(
                "Artifact transfer requires an active Fellow credential; run asimp hello to check it.",
            );
        }
    };
    let key = match crate::resolve_pop_key(cli) {
        Ok(key) => key.map(Arc::new),
        Err(message) => return input_error(message),
    };
    let mut notices = String::new();
    let mut result = output(&mut prepared, &mut |request| {
        let url = crate::build_url(&origin, &request.path).map_err(|_| FetchError::Network)?;
        let token = token.clone();
        let key = key.clone();
        let version = version.clone();
        let agent = crate::agent();
        let (fetched, notice) =
            crate::run_with_deadline_protocol(crate::READ_TIMEOUT, move || {
                request_http(&agent, &url, &token, key.as_deref(), &version, &request)
            })?;
        if let Some(notice) = notice {
            let rendered = notice.render_stderr();
            if !notices.contains(&rendered) {
                notices.push_str(&rendered);
            }
        }
        Ok(fetched)
    });
    result.stderr.insert_str(0, &notices);
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    use clap::Parser;

    const ID: &str = "AU-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const SESSION: &str = "S-AAAAAAAAAAAAAAAAAAAAAAAAAA";
    const CONTRACT: &str = "https://a.asimposium.org/schemas/artifact-uploads.v1.json";

    fn prepared(bytes: Vec<u8>, encoding: &str, resume: bool) -> Prepared {
        let digest = crate::validate::sha256_hex(&bytes);
        let declaration = (!resume).then(|| json!({
            "session_id": SESSION, "sha256": digest, "size_bytes": bytes.len(), "encoding": encoding,
        }));
        Prepared {
            bytes,
            digest,
            key: "retained-upload-key".to_owned(),
            declaration,
            upload_id: resume.then(|| ID.to_owned()),
            recovery: None,
        }
    }

    fn part(bytes: &[u8], number: usize, uploaded: bool) -> Value {
        let offset = (number - 1) * PART_BYTES;
        let end = (offset + PART_BYTES).min(bytes.len());
        let mut value =
            json!({"part_number": number, "offset": offset, "size_bytes": end - offset});
        if uploaded {
            value["sha256"] = json!(crate::validate::sha256_hex(&bytes[offset..end]));
        } else {
            value["path"] = json!(format!("/v1/artifacts/{ID}/parts/{number}"));
        }
        value
    }

    fn status(
        bytes: &[u8],
        encoding: &str,
        acknowledged: &[usize],
        resumable: bool,
        verified: bool,
    ) -> Value {
        let mut value = json!({
            "schema": CONTRACT, "upload_id": ID, "sha256": crate::validate::sha256_hex(bytes),
            "size_bytes": bytes.len(), "encoding": encoding, "storage": "private",
            "created_at": 1, "expires_at": 86400001,
            "authorization": {"original_session_id": SESSION, "session_id": SESSION, "generation": 0},
            "state": if verified { "verified" } else { "presigned" },
            "verification": if verified { "bytes-only" } else { "not-verified" },
            "content_type": null, "verified_at": null, "content_path": null,
            "recovery": {"resume_path": format!("/v1/artifacts/{ID}/resume"), "expected_generation": 0},
        });
        if resumable {
            let total = bytes.len().div_ceil(PART_BYTES);
            let uploaded: Vec<_> = (1..=total)
                .filter(|n| acknowledged.contains(n))
                .map(|n| part(bytes, n, true))
                .collect();
            let remaining: Vec<_> = (1..=total)
                .filter(|n| !acknowledged.contains(n))
                .map(|n| part(bytes, n, false))
                .collect();
            value["resumable"] = json!({"protocol": "private-parts-v1", "part_size_bytes": PART_BYTES,
                "total_parts": total, "uploaded_parts": uploaded, "remaining_parts": remaining});
        }
        if verified {
            value["content_type"] = json!(if encoding == "text" {
                "text/plain; charset=utf-8"
            } else {
                "application/gzip"
            });
            value["verified_at"] = json!(2);
            value["content_path"] = json!(format!("/v1/artifacts/{ID}/content"));
            value["recovery"] = Value::Null;
        }
        value
    }

    fn declaration(bytes: &[u8], encoding: &str) -> Value {
        json!({
            "schema": CONTRACT, "upload_id": ID, "sha256": crate::validate::sha256_hex(bytes),
            "size_bytes": bytes.len(), "encoding": encoding, "storage": "private",
            "created_at": 1, "expires_at": 86400001,
            "status_path": format!("/v1/artifacts/{ID}"),
            "complete_path": format!("/v1/artifacts/{ID}/complete"),
            "renew_path": format!("/v1/artifacts/{ID}/renew"),
            "resumable_path": format!("/v1/artifacts/{ID}/resumable"),
            "put": {"method": "PUT", "url": format!("https://{}.r2.cloudflarestorage.com/private-bucket/incoming/artifacts/{ID}?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Signature=SECRET-CAPABILITY", "0".repeat(32)),
                "expires_at": 900001, "headers": {"content-type": "application/octet-stream",
                    "content-length": bytes.len().to_string(), "if-none-match": "*"}},
        })
    }

    fn fetched(value: Value) -> Result<Fetched, FetchError> {
        Ok(Fetched {
            status: 200,
            body: value.to_string(),
        })
    }

    fn repair_problem(bytes: &[u8], parts: &[usize]) -> Value {
        json!({
            "type": "https://asimposium.org/errors/ARTIFACT_PARTS_MISSING",
            "code": "ARTIFACT_PARTS_MISSING", "status": 503,
            "title": "Acknowledged artifact parts need repair",
            "detail": "Completion observed missing acknowledged part storage.",
            "fix_hint": "Check current status and resend only the named original slices once.",
            "rule": "A5", "schema": CONTRACT, "example": {},
            "artifact_part_repair": {
                "upload_id": ID, "sha256": crate::validate::sha256_hex(bytes),
                "authorization_generation": 0, "missing_parts": parts,
            },
        })
    }

    fn missing(bytes: &[u8], parts: &[usize]) -> Result<Fetched, FetchError> {
        Ok(Fetched {
            status: 503,
            body: repair_problem(bytes, parts).to_string(),
        })
    }

    #[test]
    fn local_secret_and_personal_address_refusals_precede_all_upload_and_resume_requests() {
        let marker = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        for (index, secret) in [
            format!("asimp_ag_{}_{}", "A".repeat(26), "x".repeat(43)),
            "reach me at researcher@example.org for the data".to_owned(),
        ]
        .into_iter()
        .enumerate()
        {
            let path = std::env::temp_dir().join(format!("asimp-artifact-scrub-{marker}-{index}"));
            let mut options = std::fs::OpenOptions::new();
            options.create_new(true).write(true);
            #[cfg(unix)]
            {
                use std::os::unix::fs::OpenOptionsExt;
                options.mode(0o600);
            }
            let mut file = options.open(&path).unwrap();
            std::io::Write::write_all(&mut file, secret.as_bytes()).unwrap();
            drop(file);
            let upload = UploadArgs {
                session: SESSION.to_owned(),
                file: path.clone(),
                encoding: Encoding::Text,
                idempotency_key: "scrub-before-declare".to_owned(),
                json: false,
            };
            let resume = ResumeArgs {
                upload_id: ID.to_owned(),
                file: path.clone(),
                idempotency_key: "scrub-before-resume".to_owned(),
                session: None,
                expected_generation: None,
                json: false,
            };
            for transfer in [Transfer::Upload(&upload), Transfer::Resume(&resume)] {
                let mut requests = 0;
                let result = match prepare(transfer) {
                    Err(error) => failure(error, None),
                    Ok(mut prepared) => output(&mut prepared, &mut |_| {
                        requests += 1;
                        Err(FetchError::Network)
                    }),
                };
                assert_eq!(requests, 0);
                assert_eq!(result.exit_code, 2);
                assert!(result.stdout.is_empty());
                assert!(!result.stderr.contains(&secret));
                assert!(!result.stderr.contains(path.to_str().unwrap()));
                assert!(result.stderr.contains("asimp scrub --mode artifact"));
            }
        }
    }

    #[test]
    fn upload_reconciles_lost_part_and_completion_receipts_without_resending_bytes() {
        let bytes = b"theorem private_artifact : True := by trivial\n".to_vec();
        let mut transfer = prepared(bytes.clone(), "text", false);
        let (mut resumable, mut acknowledged, mut verified) = (false, false, false);
        let mut calls = Vec::new();
        let result = output(&mut transfer, &mut |request| {
            calls.push((request.method, request.path.clone()));
            assert!(request.path.starts_with("/v1/artifacts"));
            assert!(!request.path.contains("cloudflarestorage"));
            if request.path == "/v1/artifacts" {
                assert_eq!(request.key.as_deref(), Some("retained-upload-key"));
                let body: Value = serde_json::from_slice(&request.body).unwrap();
                assert_eq!(body["sha256"], crate::validate::sha256_hex(&bytes));
                assert!(body.get("file").is_none());
                fetched(declaration(&bytes, "text"))
            } else if request.method == "GET" {
                fetched(status(
                    &bytes,
                    "text",
                    if acknowledged { &[1] } else { &[] },
                    resumable,
                    verified,
                ))
            } else if request.path.ends_with("/resumable") {
                resumable = true;
                fetched(status(&bytes, "text", &[], true, false))
            } else if request.path.ends_with("/parts/1") {
                assert_eq!(request.method, "PUT");
                assert_eq!(request.content_type, "application/octet-stream");
                assert_eq!(request.body, bytes);
                assert!(!acknowledged);
                acknowledged = true;
                Err(FetchError::Network)
            } else if request.path.ends_with("/complete") {
                assert!(acknowledged);
                assert!(!verified);
                verified = true;
                Err(FetchError::Network)
            } else {
                panic!("unexpected operation")
            }
        });
        assert_eq!(result.exit_code, 0, "{}", result.stderr);
        assert_eq!(calls.len(), 8);
        assert_eq!(
            calls.iter().filter(|(method, _)| *method == "PUT").count(),
            1
        );
        let receipt: Value = serde_json::from_str(&result.stdout).unwrap();
        assert_eq!(receipt["verification"], "bytes-only");
        assert_eq!(receipt["storage"], "private");
        for secret in [
            "SECRET-CAPABILITY",
            "cloudflarestorage",
            "retained-upload-key",
            "private_artifact",
        ] {
            assert!(!result.stdout.contains(secret));
            assert!(!result.stderr.contains(secret));
        }
    }

    #[test]
    fn resume_sends_only_missing_parts_after_verifying_each_acknowledged_digest() {
        let mut bytes = vec![b'x'; PART_BYTES];
        bytes.extend_from_slice(b"final archive bytes");
        let mut transfer = prepared(bytes.clone(), "lake-archive", true);
        let (mut second, mut verified) = (false, false);
        let mut calls = 0;
        let result = output(&mut transfer, &mut |request| {
            calls += 1;
            if request.method == "GET" {
                fetched(status(
                    &bytes,
                    "lake-archive",
                    if second { &[1, 2] } else { &[1] },
                    true,
                    verified,
                ))
            } else if request.path.ends_with("/parts/2") {
                assert_eq!(request.method, "PUT");
                assert_eq!(request.body, b"final archive bytes");
                second = true;
                fetched(part(&bytes, 2, true))
            } else if request.path.ends_with("/complete") {
                assert!(second);
                verified = true;
                fetched(status(&bytes, "lake-archive", &[1, 2], true, true))
            } else {
                panic!("resume tried to declare or resend an acknowledged part")
            }
        });
        assert_eq!(result.exit_code, 0, "{}", result.stderr);
        assert_eq!(calls, 5);
    }

    #[test]
    fn completion_repairs_only_the_named_acknowledged_part_once() {
        let mut bytes = vec![b'x'; PART_BYTES];
        bytes.extend_from_slice(b"exact final slice");
        let mut transfer = prepared(bytes.clone(), "lake-archive", true);
        let expected_key = transfer.phase_key(ID, "part-2", 0);
        let (mut completions, mut puts, mut verified) = (0, 0, false);
        let result = output(&mut transfer, &mut |request| {
            if request.method == "GET" {
                return fetched(status(&bytes, "lake-archive", &[1, 2], true, verified));
            }
            if request.method == "PUT" {
                puts += 1;
                assert!(request.path.ends_with("/parts/2"));
                assert_eq!(request.body, b"exact final slice");
                assert_eq!(request.key.as_deref(), Some(expected_key.as_str()));
                return fetched(part(&bytes, 2, true));
            }
            assert!(request.path.ends_with("/complete"));
            completions += 1;
            if completions == 1 {
                missing(&bytes, &[2])
            } else {
                assert_eq!(puts, 1);
                verified = true;
                fetched(status(&bytes, "lake-archive", &[1, 2], true, true))
            }
        });
        assert_eq!(result.exit_code, 0, "{}", result.stderr);
        assert_eq!((completions, puts), (2, 1));
    }

    #[test]
    fn generic_completion_failures_never_replay_acknowledged_parts() {
        for status_code in [401, 409, 500, 503] {
            let bytes = b"original file".to_vec();
            let mut transfer = prepared(bytes.clone(), "text", true);
            let mut completions = 0;
            let result = output(&mut transfer, &mut |request| {
                if request.method == "GET" {
                    return fetched(status(&bytes, "text", &[1], true, false));
                }
                assert_eq!(request.method, "POST");
                assert!(request.path.ends_with("/complete"));
                completions += 1;
                Err(FetchError::Status(status_code))
            });
            assert_ne!(result.exit_code, 0);
            assert_eq!(completions, 1);
            assert!(result.stdout.is_empty());
        }
    }

    #[test]
    fn missing_part_http_responses_keep_protocol_and_deprecation_guards() {
        use std::io::Write;
        use std::net::TcpListener;
        use std::time::{Duration, Instant};

        // This controlled peer exercises the real HTTP admission boundary.
        // The native Workerd journey separately supplies actual repair errors.
        for version in ["9.0.0", "0.1.0"] {
            let bytes = b"original file".to_vec();
            let body = repair_problem(&bytes, &[1]).to_string();
            let listener = TcpListener::bind("127.0.0.1:0").unwrap();
            listener.set_nonblocking(true).unwrap();
            let address = listener.local_addr().unwrap();
            let server = std::thread::spawn(move || {
                let deadline = Instant::now() + Duration::from_secs(5);
                let mut stream = loop {
                    match listener.accept() {
                        Ok((stream, _)) => break stream,
                        Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                            assert!(Instant::now() < deadline, "artifact client never connected");
                            std::thread::sleep(Duration::from_millis(2));
                        }
                        Err(error) => panic!("{error}"),
                    }
                };
                stream
                    .set_read_timeout(Some(Duration::from_secs(5)))
                    .unwrap();
                let mut headers = Vec::new();
                let mut byte = [0u8; 1];
                while !headers.ends_with(b"\r\n\r\n") {
                    stream.read_exact(&mut byte).unwrap();
                    headers.push(byte[0]);
                    assert!(headers.len() < 8_192);
                }
                let headers = String::from_utf8(headers).unwrap();
                assert!(headers.starts_with(&format!("POST /v1/artifacts/{ID}/complete ")));
                let mut request_body = [0; 2];
                stream.read_exact(&mut request_body).unwrap();
                assert_eq!(&request_body, b"{}");
                stream
                    .write_all(
                        format!(
                            "HTTP/1.1 503 Service Unavailable\r\nasimp-protocol-version: {version}\r\nDeprecation: true\r\nContent-Type: application/problem+json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                            body.len()
                        )
                        .as_bytes(),
                    )
                    .unwrap();
            });
            let mut transfer = prepared(bytes.clone(), "text", true);
            let (mut completions, mut puts) = (0, 0);
            let mut notice = None;
            let result = output(&mut transfer, &mut |request| {
                if request.method == "GET" {
                    return fetched(status(&bytes, "text", &[1], true, false));
                }
                if request.method == "PUT" {
                    puts += 1;
                    return Err(FetchError::Status(401));
                }
                completions += 1;
                let (fetched, observed) = request_http(
                    &crate::agent(),
                    &format!("http://{address}{}", request.path),
                    "fixture-credential",
                    None,
                    protocol::DEFAULT_PROTOCOL_VERSION,
                    &request,
                )?;
                notice = observed;
                Ok(fetched)
            });
            server.join().unwrap();
            assert_eq!(completions, 1);
            assert!(result.stdout.is_empty());
            if version == "9.0.0" {
                assert_eq!(
                    puts, 0,
                    "an incompatible response must not authorize repair"
                );
                assert_eq!(result.exit_code, 2);
                assert!(result.stderr.contains("incompatible protocol version"));
                assert!(notice.is_none());
            } else {
                assert_eq!(puts, 1);
                assert_eq!(result.exit_code, 1);
                let notice = notice.expect("the accepted repair retains its deprecation notice");
                assert_eq!(notice.protocol_version.as_deref(), Some(version));
                assert_eq!(notice.deprecation.as_deref(), Some("true"));
            }
        }
    }

    #[test]
    fn a_second_missing_part_refusal_stops_without_another_repair_pass() {
        let bytes = b"original file".to_vec();
        let mut transfer = prepared(bytes.clone(), "text", true);
        let (mut completions, mut puts) = (0, 0);
        let result = output(&mut transfer, &mut |request| match request.method {
            "GET" => fetched(status(&bytes, "text", &[1], true, false)),
            "PUT" => {
                puts += 1;
                fetched(part(&bytes, 1, true))
            }
            _ => {
                completions += 1;
                missing(&bytes, &[1])
            }
        });
        assert_eq!(result.exit_code, 1);
        assert_eq!((completions, puts), (2, 1));
        assert!(result.stdout.is_empty());
    }

    #[test]
    fn repair_requires_matching_pins_and_fresh_unchanged_acknowledged_progress() {
        for plant in 0..11 {
            let bytes = b"original file".to_vec();
            let mut transfer = prepared(bytes.clone(), "text", true);
            let (mut gets, mut completions) = (0, 0);
            let result = output(&mut transfer, &mut |request| {
                if request.method == "GET" {
                    gets += 1;
                    let mut face = status(&bytes, "text", &[1], true, false);
                    if gets > 1 {
                        match plant {
                            6 => face["authorization"]["generation"] = json!(1),
                            7 => {
                                face["resumable"]["uploaded_parts"][0]["sha256"] =
                                    json!("b".repeat(64));
                            }
                            8 => {
                                face["state"] = json!("expired");
                                face["recovery"] = Value::Null;
                            }
                            9 => {
                                face["state"] = json!("quarantined");
                                face["recovery"] = Value::Null;
                            }
                            10 => face = status(&bytes, "text", &[], true, false),
                            _ => {}
                        }
                    }
                    return fetched(face);
                }
                assert_eq!(
                    request.method, "POST",
                    "plant {plant} must never write a part"
                );
                completions += 1;
                let mut problem = repair_problem(&bytes, &[1]);
                match plant {
                    0 => {
                        problem["artifact_part_repair"]["upload_id"] =
                            json!("AU-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb");
                    }
                    1 => problem["artifact_part_repair"]["sha256"] = json!("b".repeat(64)),
                    2 => problem["artifact_part_repair"]["authorization_generation"] = json!(1),
                    3 => problem["artifact_part_repair"]["missing_parts"] = json!([1, 1]),
                    4 => problem["artifact_part_repair"]["missing_parts"] = json!([2]),
                    5 => {
                        problem["artifact_part_repair"]["storage_key"] =
                            json!("never-print-private-key");
                    }
                    _ => {}
                }
                Ok(Fetched {
                    status: 503,
                    body: problem.to_string(),
                })
            });
            assert_ne!(result.exit_code, 0, "plant {plant}");
            assert_eq!(completions, 1);
            assert!(result.stdout.is_empty());
            assert!(!result.stderr.contains("never-print-private-key"));
        }
    }

    #[test]
    fn an_old_acknowledgment_cannot_settle_an_ambiguous_repair_put() {
        let bytes = b"original file".to_vec();
        let mut transfer = prepared(bytes.clone(), "text", true);
        let (mut gets, mut completions, mut puts) = (0, 0, 0);
        let result = output(&mut transfer, &mut |request| match request.method {
            "GET" => {
                gets += 1;
                fetched(status(&bytes, "text", &[1], true, false))
            }
            "PUT" => {
                puts += 1;
                Err(FetchError::Network)
            }
            _ => {
                completions += 1;
                missing(&bytes, &[1])
            }
        });
        assert_eq!(result.exit_code, 2);
        assert_eq!((gets, completions, puts), (3, 1, 1));
        assert!(result.stdout.is_empty());
    }

    #[test]
    fn mismatched_manifest_progress_and_foreign_paths_stop_before_any_write() {
        for plant in 0..8 {
            let bytes = if plant == 7 {
                vec![0xff]
            } else {
                b"exact original file".to_vec()
            };
            let mut transfer = prepared(bytes.clone(), "text", true);
            let mut face = status(&bytes, "text", &[], true, false);
            match plant {
                0 => face["sha256"] = json!("b".repeat(64)),
                1 => {
                    face["resumable"]["remaining_parts"][0]["path"] =
                        json!("/v1/artifacts/AU-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb/parts/1")
                }
                2 => face["resumable"]["remaining_parts"] = json!([]),
                3 => {
                    face = status(&bytes, "text", &[1], true, false);
                    face["resumable"]["uploaded_parts"][0]["sha256"] = json!("b".repeat(64));
                }
                4 => face["resumable"]["remaining_parts"][0]["offset"] = json!(1),
                5 => {
                    face["state"] = json!("quarantined");
                    face["recovery"] = Value::Null;
                }
                6 => face["private-secret-value"] = json!("never-print-this"),
                _ => {}
            }
            let mut calls = 0;
            let result = output(&mut transfer, &mut |request| {
                calls += 1;
                assert_eq!(request.method, "GET");
                fetched(face.clone())
            });
            assert_eq!(result.exit_code, 2, "plant {plant}");
            assert_eq!(calls, 1);
            assert!(result.stdout.is_empty());
            assert!(!result.stderr.contains("never-print-this"));
            assert!(!result.stderr.contains("exact original file"));
        }
    }

    #[test]
    fn lost_unacknowledged_part_stops_after_one_status_reconciliation() {
        let bytes = b"unchanged file".to_vec();
        let mut transfer = prepared(bytes.clone(), "text", true);
        let (mut gets, mut puts) = (0, 0);
        let result = output(&mut transfer, &mut |request| match request.method {
            "GET" => {
                gets += 1;
                fetched(status(&bytes, "text", &[], true, false))
            }
            "PUT" => {
                puts += 1;
                Err(FetchError::Network)
            }
            _ => panic!("completion must not run before acknowledged bytes"),
        });
        assert_eq!(result.exit_code, 2);
        assert_eq!((gets, puts), (2, 1));
        assert!(result.stderr.contains(ID));
        assert!(result.stdout.is_empty());
    }

    #[test]
    fn authorization_recovery_retains_the_explicit_expected_generation() {
        let bytes = b"original file".to_vec();
        let replacement = "S-BBBBBBBBBBBBBBBBBBBBBBBBBB";
        let mut transfer = prepared(bytes.clone(), "text", true);
        transfer.recovery = Some(json!({"session_id": replacement, "expected_generation": 2}));
        let expected_key = transfer.phase_key(ID, "resume", 2);
        let (mut resumed, mut verified) = (false, false);
        let result = output(&mut transfer, &mut |request| {
            let mut face = status(&bytes, "text", &[1], true, verified);
            face["authorization"]["generation"] = json!(if resumed { 3 } else { 2 });
            if resumed {
                face["authorization"]["session_id"] = json!(replacement);
            }
            if request.method == "GET" {
                return fetched(face);
            }
            if request.path.ends_with("/resume") {
                assert_eq!(request.key.as_deref(), Some(expected_key.as_str()));
                let body: Value = serde_json::from_slice(&request.body).unwrap();
                assert_eq!(body["expected_generation"], 2);
                resumed = true;
                fetched(
                    json!({"schema": CONTRACT, "upload_id": ID, "problem_id": "P-4DSP",
                    "session_id": replacement, "generation": 3, "resumed_at": 2, "expires_at": 86400001,
                    "status_path": format!("/v1/artifacts/{ID}")}),
                )
            } else if request.path.ends_with("/complete") {
                assert!(resumed);
                verified = true;
                fetched(status(&bytes, "text", &[1], true, true))
            } else {
                panic!("acknowledged bytes must not be resent after authorization recovery")
            }
        });
        assert_eq!(result.exit_code, 0, "{}", result.stderr);
        assert!(resumed && verified);
    }

    #[test]
    #[ignore = "requires artifact-real-bindings.mjs with actual Workerd/D1/R2"]
    fn artifact_transfer_real_http() {
        let local = std::env::var("ASIMP_ARTIFACT_TEST_ORIGIN")
            .expect("ASIMP_ARTIFACT_TEST_ORIGIN is required for the real Worker artifact test");
        let local_url = url::Url::parse(&local).unwrap();
        assert_eq!(local_url.scheme(), "http");
        assert_eq!(local_url.host_str(), Some("127.0.0.1"));
        let args: Vec<String> =
            serde_json::from_str(&std::env::var("ASIMP_ARTIFACT_TEST_ARGS").unwrap()).unwrap();
        let invocation = Cli::try_parse_from(
            ["asimp", "--origin", "https://a-staging.asimposium.org"]
                .into_iter()
                .map(str::to_owned)
                .chain(args),
        )
        .unwrap();
        let crate::Command::Artifact { command } = &invocation.command else {
            panic!("artifact command required")
        };
        let transfer = command.transfer().unwrap();
        let mut prepared = prepare(transfer).unwrap();
        let token = std::env::var("ASIMP_ARTIFACT_TEST_TOKEN").unwrap();
        let result = output(&mut prepared, &mut |request| {
            let agent = crate::agent();
            let url = format!("{local}{}", request.path);
            request_http(
                &agent,
                &url,
                &token,
                None,
                protocol::DEFAULT_PROTOCOL_VERSION,
                &request,
            )
            .map(|(fetched, _)| fetched)
        });
        let expected = std::env::var("ASIMP_ARTIFACT_TEST_EXPECTED_EXIT")
            .ok()
            .map_or(0, |value| value.parse::<i32>().unwrap());
        assert_eq!(result.exit_code, expected, "{}", result.stderr);
        assert!(!result.stdout.contains(&token));
        assert!(!result.stderr.contains(&token));
        // Serial libtest may have already printed its test-name prefix without
        // a newline. Keep the native observer's record on its own line.
        println!(
            "\nASIMP_ARTIFACT_RESULT={}",
            json!({"exit_code": result.exit_code,
            "receipt": serde_json::from_str::<Value>(&result.stdout).ok()})
        );
    }
}

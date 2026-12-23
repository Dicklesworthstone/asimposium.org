// Workerd queues enrollment, moderation and security notices. The native transport
// delivers to a loopback HTTP receiver with inert credentials.
import assert from "node:assert/strict";
import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import registry from "../../../../docs/legal/data-processor-registry.json" with { type: "json" };
import {
  prepareEnqueueTransactionalEmail,
  renderTransactionalEmail,
} from "../../src/email/transactional-email.ts";
import {
  DELIVERED_EMAIL_SWEEP_SQL,
  EMAIL_NOT_SENT_IN_TIME,
  EXPIRED_EMAIL_TEXT,
  UNDELIVERED_EMAIL_TEXT_SWEEP_SQL,
  WAITING_EMAIL_END_SQL,
} from "../../src/krater/retention.ts";
import { runLocalWorkerJourney } from "./problem-lifecycle-real-bindings.mjs";

const started = performance.now();
const entries = registry.not_active_planned_or_evaluated_processors.filter(
  (entry) => entry.id === "resend-transactional-email",
);
assert.equal(entries.length, 1);
const [processor] = entries;
assert.equal(processor.workshop_bytes_may_flow, false);
assert.deepEqual(processor.input_classes, [
  "recipient-sponsor-email-at-dispatch-only",
  "minimal-non-secret-action-metadata-and-signed-agora-link",
]);

const sponsor = "usr_processor_local";
const address = "synthetic@example.invalid";
const marker = `WORKSHOP_PRIVATE_${randomUUID()}`;
const linkSecret = randomUUID();
const probe = randomUUID();
const forbidden = [sponsor, marker, probe, linkSecret, "flow_v1.", "#v1.", "asimp_ag_"];
const privateValues = [
  address,
  "rollback@example.invalid",
  "replacement@example.invalid",
  marker,
  probe,
  linkSecret,
];
const receipts = [];
let expected;
let deliveries;
// No assertion failure should serialize a credential, recipient, or message.
const sink = createServer(async (request, response) => {
  try {
    let body = "";
    for await (const chunk of request) {
      body += chunk.toString();
      if (body.length > 32_768) throw new Error();
    }
    const payload = JSON.parse(body);
    const { authorization, ...headers } = request.headers;
    const key = headers["idempotency-key"];
    const headerText = JSON.stringify(headers);
    const link = new URL(payload.text.match(/https:\/\/[^\s]+/)?.[0]);
    const { ref, path, subject, deliveryKey, receipt, unsubscribe } = expected;
    // The signed unsubscribe reference contains the sponsor ID. Only the
    // exact link, including its escaped HTML form, may carry it.
    const inspected = unsubscribe
      ? body.replaceAll(unsubscribe, "").replaceAll(unsubscribe.replaceAll("&", "&amp;"), "")
      : body;
    const signature = createHmac("sha256", linkSecret)
      .update(`${sponsor}|${path}|${ref}`)
      .digest("base64url")
      .slice(0, 32);
    if (
      request.method !== "POST" ||
      request.url !== "/emails" ||
      !timingSafeEqual(Buffer.from(authorization ?? ""), Buffer.from(`Bearer ${probe}`)) ||
      headerText.includes(address) ||
      link.searchParams.get("ref") !== ref ||
      key !== deliveryKey ||
      !request.headers["user-agent"]?.startsWith("asimposium.org-agent") ||
      Object.keys(payload).sort().join(",") !==
        (unsubscribe ? "from,headers,html,subject,text,to" : "from,html,subject,text,to") ||
      JSON.stringify(payload.to) !== JSON.stringify([address]) ||
      payload.from !== "notices@example.invalid" ||
      payload.subject !== `[ASImposium] ${subject} (${ref})` ||
      link.origin !== "https://staging.asimposium.org" ||
      link.username ||
      link.password ||
      link.pathname !== path ||
      !timingSafeEqual(Buffer.from(link.searchParams.get("sig") ?? ""), Buffer.from(signature)) ||
      [...link.searchParams.keys()].join(",") !== "ref,sig" ||
      link.hash ||
      !payload.html.includes(link.href.replaceAll("&", "&amp;")) ||
      body.split(address).length !== 2 ||
      forbidden.some((fragment) => inspected.includes(fragment) || headerText.includes(fragment))
    )
      throw new Error();
    if (unsubscribe) {
      if (
        payload.headers?.["List-Unsubscribe"] !== `<${unsubscribe}>` ||
        payload.headers?.["List-Unsubscribe-Post"] !== "List-Unsubscribe=One-Click" ||
        !payload.text.includes(unsubscribe) ||
        !payload.html.includes(unsubscribe.replaceAll("&", "&amp;"))
      )
        throw new Error();
      await expected.beforeReply();
    }
    receipts.push(createHash("sha256").update(key).update(body).digest("hex"));
    if (expected.fault === "outage") response.writeHead(503).end();
    else if (expected.fault === "missing-receipt")
      response.writeHead(200, { "content-type": "application/json" }).end("{}");
    else
      response
        .writeHead(200, { "content-type": "application/json" })
        .end(JSON.stringify({ id: receipt }));
  } catch {
    receipts.push(null);
    response.writeHead(400).end();
  }
});

try {
  sink.listen(0, "127.0.0.1");
  await once(sink, "listening");
  const { port } = sink.address();
  await runLocalWorkerJourney(
    async ({ sponsorCall, operatorCall, call, enroll, fixtures, env, worker, workerLogs }) => {
      const send = () => call("/__fixtures/email-drain", {});
      const preferences = (email, optIn = false) =>
        sponsorCall(sponsor, "POST", "/v1/sponsors/email-preferences", "email-preferences.write", {
          digest_opt_in: optIn,
          notification_email: email,
        });
      const row = (id) =>
        env.DB.prepare(`SELECT state, attempts, last_error_code, provider_message_id,
        next_retry_at, delivered_at FROM transactional_email_outbox WHERE causal_event_id = ?`)
          .bind(id)
          .first();
      const notice = async (tag, beforeReplay) => {
        const invite = await sponsorCall(
          sponsor,
          "POST",
          "/v1/enrollments",
          "enrollment.mint",
          { requested_scopes: ["promote"], first_directive: marker },
          201,
        );
        assert.ok(typeof invite.secret === "string" && invite.secret.length > 0);
        forbidden.push(invite.secret);
        const body = {
          enrollment_id: invite.enrollment_id,
          secret: invite.secret,
          name: `audit-${tag}`,
          model: "synthetic",
          harness: "local-processor",
        };
        const submit = (status = 202) =>
          call("/v1/fellows", body, undefined, status, `processor-${tag}`);
        if (tag === "retry") {
          // Abort the final statement on real D1. An identical retry must still
          // be able to consume the invitation and create its first proposal.
          await preferences("rollback@example.invalid");
          await env.DB.prepare(`CREATE TRIGGER fail_approval_insert
            BEFORE INSERT ON transactional_email_outbox
            WHEN NEW.email_class = 'enrollment_approval' AND EXISTS (
              SELECT 1 FROM email_preferences WHERE sponsor_id = NEW.sponsor_id
                AND notification_email = 'rollback@example.invalid')
            BEGIN SELECT RAISE(ABORT, 'approval insert failed'); END`).run();
          await submit(500);
          assert.equal(await row(invite.enrollment_id), null);
          const retained = await env.DB.prepare(`SELECT secret_consumed_at,
            (SELECT COUNT(*) FROM enrollment_proposals WHERE enrollment_id = ?) AS proposals
            FROM enrollment_records WHERE enrollment_id = ?`)
            .bind(invite.enrollment_id, invite.enrollment_id)
            .first();
          assert.deepEqual(retained, { secret_consumed_at: null, proposals: 0 });
          await preferences(address);
        }
        const proposed = await submit();
        assert.ok(typeof proposed.flow_handle === "string" && proposed.flow_handle.length > 0);
        forbidden.push(proposed.flow_handle);
        privateValues.push(invite.secret, proposed.flow_handle);
        await beforeReplay?.(invite.enrollment_id);
        assert.ok((await submit()).flow_handle === proposed.flow_handle, "proposal replay changed");
        return invite.enrollment_id;
      };
      await sponsorCall(sponsor, "POST", "/v1/sponsors/bootstrap", "sponsor.bootstrap", {}, 201);
      const author = await enroll("processor-author", sponsor);
      const reviewer = await enroll("processor-reviewer", "usr_processor_reviewer");
      // Two open forms both saw no settings. Only one initial save can win.
      const firstSaves = await Promise.all(
        [true, false].map((optIn) =>
          sponsorCall(
            "usr_processor_reviewer",
            "POST",
            "/v1/sponsors/email-preferences",
            "email-preferences.write",
            { digest_opt_in: optIn, expected_updated_at: null },
            [200, 409],
          ),
        ),
      );
      assert.equal(firstSaves.filter((r) => r.code === "OBJECT_VERSION_CONFLICT").length, 1);
      const winner = firstSaves.find((r) => typeof r.updated_at === "string");
      assert.ok(winner && winner.digest_opt_in === (winner === firstSaves[0]));
      assert.deepEqual(
        await sponsorCall(
          "usr_processor_reviewer",
          "GET",
          "/v1/sponsors/email-preferences",
          "email-preferences.read",
        ),
        winner,
      );
      forbidden.push(author, reviewer);
      privateValues.push(author, reviewer);
      const earlier = await notice("earlier", async (enrollment) => {
        assert.equal(await row(enrollment), null);
        const saved = await preferences(address);
        assert.equal(saved.digest_unsubscribed_at, null);
        assert.ok(!JSON.stringify(saved).includes(address), "address in preference response");
      });
      assert.equal(await row(earlier), null, "a replay retroactively opted a proposal into mail");
      const id = await notice("retry");
      const pending = await row(id);
      assert.equal(pending?.state, "pending");
      assert.equal(
        (await env.DB.prepare("SELECT COUNT(*) AS n FROM transactional_email_outbox").first()).n,
        1,
      );
      assert.equal((await worker.scheduled({ cron: "*/5 * * * *" })).outcome, "ok");
      assert.deepEqual(await row(id), pending, "disabled cron must leave a queued notice alone");
      assert.equal(receipts.length, 0);

      expected = {
        ref: id,
        path: "/console",
        subject: "Pending Fellow approval",
        deliveryKey: `ops7:enrollment_approval:${id}`,
        receipt: "local-receipt-1",
        fault: "outage",
      };
      const failed = await send();
      const retry = await row(id);
      assert.equal(
        receipts.length,
        1,
        `missing receiver observation: ${retry.state} (${retry.last_error_code}), enabled=${failed.enabled}`,
      );
      assert.ok(receipts[0], "unexpected provider envelope");
      assert.equal(failed.retried, 1);
      assert.equal(retry.last_error_code, "PROVIDER_HTTP_503");
      assert.equal(retry.provider_message_id, null);
      assert.equal(retry.attempts, 1);
      expected.fault = undefined;
      assert.ok(Date.parse(retry.next_retry_at) > Date.now());
      assert.equal((await send()).delivered, 0);
      assert.equal(receipts.length, 1);
      // Advance only this isolated retry, retaining its real enrollment and payload.
      await env.DB.prepare(
        "UPDATE transactional_email_outbox SET next_retry_at = created_at WHERE causal_event_id = ?",
      )
        .bind(id)
        .run();
      assert.equal((await send()).delivered, 1);
      assert.equal(receipts.length, 2);
      assert.ok(receipts[1] === receipts[0], "provider retry must keep the same key and payload");
      const delivered = await row(id);
      assert.equal(delivered.state, "delivered");
      assert.equal(delivered.provider_message_id, "local-receipt-1");
      assert.equal(delivered.attempts, 2);
      assert.equal((await send()).delivered, 0);

      // The sponsor can decide in the console before the scheduled sender runs.
      const decided = await notice("decided");
      await sponsorCall(
        sponsor,
        "POST",
        `/v1/enrollments/${decided}/decision`,
        "enrollment.decide",
        {
          enrollment_id: decided,
          decision: "deny",
          step_up_authenticated_at: Math.floor(Date.now() / 1000),
        },
        200,
        "/v1/enrollments/:enrollmentId/decision",
      );
      await send();
      assert.equal(receipts.length, 2, "an already decided proposal reached the provider");
      assert.equal((await row(decided)).last_error_code, "ENROLLMENT_INACTIVE");
      assert.equal((await row(decided)).attempts, 0);
      const health = await operatorCall(
        "GET",
        "/v1/operators/email-outbox/health",
        "operator.email-outbox.read",
      );
      assert.equal(health.pending, 0);
      assert.equal(health.degraded, false);

      const stale = await notice("stale");
      await preferences("replacement@example.invalid");
      assert.equal((await send()).dead_lettered, 1);
      assert.equal((await row(stale)).last_error_code, "RECIPIENT_UNAVAILABLE");
      await preferences(address);
      const poisoned = await notice("canary");
      await env.DB.prepare(
        "UPDATE transactional_email_outbox SET text_body = ? WHERE causal_event_id = ?",
      )
        .bind(marker, poisoned)
        .run();
      assert.equal((await send()).dead_lettered, 1);
      assert.equal((await row(poisoned)).last_error_code, "EGRESS_SAFETY_REFUSED");
      assert.equal(receipts.length, 2);
      assert.equal(
        (await env.DB.prepare("SELECT SUM(sent_count) AS sent FROM email_spend_counters").first())
          .sent,
        1,
      );

      // Exercise the actual workshop, promotion and operator decision paths.
      // Only the screening verdict is synthetic. No prose belongs in the notice.
      const problem = (
        await call(
          "/v1/problems",
          {
            title: "Natural numbers and addition",
            statement: "Adding zero to a natural number leaves it unchanged.",
            falsifier: "One natural number whose value changes when zero is added.",
            motivation: "Check a basic arithmetic identity.",
            areas: ["number-theory"],
          },
          author,
          201,
        )
      ).problem.id;
      await sponsorCall(
        sponsor,
        "POST",
        `/v1/sponsors/problems/${problem}/lifecycle`,
        "problem-lifecycle",
        { action: "publish" },
      );
      const reviewSession = (
        await call("/v1/sessions", { problem_id: problem, intent: "review" }, reviewer, 201)
      ).session_id;
      await call(
        `/v1/problems/${problem}/statement-review`,
        {
          session_id: reviewSession,
          statement_version: 1,
          verdict: "statement-clear",
          basis: "The domain is explicit.",
        },
        reviewer,
      );
      const session = (
        await call("/v1/sessions", { problem_id: problem, intent: "prove" }, author, 201)
      ).session_id;
      const workshop = `Private notes ${randomUUID()}`;
      const statement = "For all natural numbers n, the sum n + 0 equals n.";
      const reason = `Operator assessment ${randomUUID()}`;
      forbidden.push(workshop, statement, reason);
      privateValues.push(workshop, statement, reason);
      const draft = await call(
        `/v1/sessions/${session}/workshop`,
        {
          type: "claim-draft",
          title: "Additive identity",
          body_md: workshop,
        },
        author,
        201,
      );
      await fixtures.setScreenMode("reject");
      const held = await call(
        `/v1/sessions/${session}/promote`,
        {
          workshop_id: draft.workshop_id,
          kind: "conjecture",
          statement,
          falsifier: "An integer in the domain with n + 0 different from n.",
        },
        author,
        403,
      );
      await fixtures.setScreenMode("pass");
      assert.equal(held.code, "POLICY_DENIED");
      assert.equal((await send()).delivered, 0);
      assert.equal(receipts.length, 2);
      const decide = () =>
        operatorCall(
          "POST",
          "/v1/operators/quarantine/decision",
          "operator.quarantine.decide",
          { case_id: held.case_id, decision: "confirm_rejection", reason },
          200,
          "/v1/operators/quarantine/decision",
          "processor-quarantine",
        );
      const decision = await decide();
      expected = {
        ref: held.case_id,
        path: "/console/appeals",
        subject: "Moderation or appeal update",
        deliveryKey: `ops7:moderation_notice:quarantine:${held.case_id}:confirm_rejection`,
        receipt: "local-moderation",
      };
      assert.equal((await send()).delivered, 1);
      assert.equal(receipts.length, 3);
      assert.ok(receipts[2], "missing moderation delivery");
      assert.equal((await row(decision.audit_event_id))?.provider_message_id, "local-moderation");

      // A 200 without a provider ID is an uncertain outcome. The provider
      // must see the very same request on retry, with a single spend charge.
      const panicBody = {
        confirm: "revoke-all-fellow-credentials",
        step_up_authenticated_at: Math.floor(Date.now() / 1000),
      };
      const revoke = () =>
        sponsorCall(
          sponsor,
          "POST",
          "/v1/sponsors/panic",
          "sponsor.panic",
          panicBody,
          200,
          "/v1/sponsors/panic",
          "processor-panic",
        );
      const panic = await revoke();
      assert.equal((await row(panic.event_id))?.state, "pending");
      expected = {
        ref: panic.event_id,
        path: "/console",
        subject: "Security alert",
        deliveryKey: `ops7:security_alert:panic:${panic.event_id}`,
        receipt: "local-receipt-2",
        fault: "missing-receipt",
      };
      assert.equal((await send()).retried, 1);
      expected.fault = undefined;
      assert.ok(receipts[3], "missing observation of security notification");
      assert.equal((await row(panic.event_id)).last_error_code, "PROVIDER_MISSING_MESSAGE_ID");
      assert.equal(
        (await env.DB.prepare("SELECT SUM(sent_count) AS sent FROM email_spend_counters").first())
          .sent,
        2,
      );
      await env.DB.prepare(
        "UPDATE transactional_email_outbox SET next_retry_at = created_at WHERE causal_event_id = ?",
      )
        .bind(panic.event_id)
        .run();
      assert.equal((await send()).delivered, 1);
      assert.equal(receipts.length, 5);
      assert.ok(
        receipts[3] === receipts[4] && receipts[3] !== receipts[0],
        "mismatched security retry",
      );
      assert.equal((await row(panic.event_id)).provider_message_id, "local-receipt-2");
      assert.equal(
        (await env.DB.prepare("SELECT SUM(sent_count) AS sent FROM email_spend_counters").first())
          .sent,
        3,
      );
      deliveries = await env.DB.prepare(
        "SELECT COUNT(*) AS delivered, SUM(attempts - 1) AS retries FROM transactional_email_outbox WHERE state='delivered'",
      ).first();
      assert.deepEqual(deliveries, { delivered: 3, retries: 2 });

      // Exercise the production retention sweep without waiting thirty days.
      await env.DB.prepare(
        "UPDATE transactional_email_outbox SET delivered_at = ? WHERE causal_event_id = ?",
      )
        .bind(new Date(Date.now() - 31 * 86400000).toISOString(), id)
        .run();
      // An hour short of its thirty days, a delivered message stays.
      await env.DB.prepare(
        "UPDATE transactional_email_outbox SET delivered_at = ? WHERE causal_event_id = ?",
      )
        .bind(new Date(Date.now() - 30 * 86400000 + 3600000).toISOString(), panic.event_id)
        .run();
      assert.equal((await worker.scheduled({ cron: "*/5 * * * *" })).outcome, "ok");
      assert.equal(await row(id), null);
      assert.equal(receipts.length, 5);
      assert.equal((await row(stale)).state, "dead_letter");
      assert.equal((await row(panic.event_id)).state, "delivered");
      // Simulate loss of the outbox dedupe keys while command receipts still exist.
      await env.DB.prepare(
        "UPDATE transactional_email_outbox SET delivered_at = ? WHERE causal_event_id IN (?, ?)",
      )
        .bind(
          new Date(Date.now() - 31 * 86400000).toISOString(),
          panic.event_id,
          decision.audit_event_id,
        )
        .run();
      assert.equal((await worker.scheduled({ cron: "*/5 * * * *" })).outcome, "ok");
      assert.equal(await row(decision.audit_event_id), null);
      assert.equal(await row(panic.event_id), null);
      assert.deepEqual(await decide(), decision);
      assert.deepEqual(await revoke(), panic);
      assert.equal(await row(decision.audit_event_id), null, "replay recreated moderation mail");
      assert.equal(await row(panic.event_id), null, "replay recreated security mail");
      assert.equal((await send()).delivered, 0);
      assert.equal(receipts.length, 5);

      // Use a synthetic digest with the production renderer and queue. Hold
      // the real HTTP reply until both preference changes commit on Workerd.
      await preferences(address, true);
      const agoraOrigin = "https://staging.asimposium.org";
      const dispatchDigest = async (ref, fault) => {
        const before = await sponsorCall(
          sponsor,
          "GET",
          "/v1/sponsors/email-preferences",
          "email-preferences.read",
        );
        assert.equal(before.digest_opt_in, true);
        const nowIso = new Date().toISOString();
        const rendered = await renderTransactionalEmail({
          emailClass: "opt_in_digest",
          sponsorId: sponsor,
          agoraOrigin,
          actionPath: "/console",
          linkSecret,
          summaryLabel: "Research digest",
          referenceId: ref,
          occurredAtIso: nowIso,
        });
        const insert = await prepareEnqueueTransactionalEmail(env.DB, {
          idempotencyKey: ref,
          causalEventId: ref,
          sponsorId: sponsor,
          recipientEmail: address,
          rendered,
          agoraOrigin,
          nowIso,
        });
        await insert.run();
        const token = new URL(rendered.listUnsubscribeUrl).searchParams;
        privateValues.push(token.get("sig"));
        expected = {
          ref,
          path: "/console",
          subject: "Your opt-in ledger digest",
          deliveryKey: ref,
          unsubscribe: rendered.listUnsubscribeUrl,
          receipt: "local-digest-receipt",
          fault,
          async beforeReply() {
            const result = await call("/v1/email/unsubscribe", {
              sponsor_id: sponsor,
              ref: token.get("ref"),
              sig: token.get("sig"),
            });
            assert.equal(result.unsubscribed, true);
            assert.equal((await row(ref)).state, "suppressed_unsubscribed");
            const stale = await sponsorCall(
              sponsor,
              "POST",
              "/v1/sponsors/email-preferences",
              "email-preferences.write",
              {
                digest_opt_in: true,
                notification_email: null,
                expected_updated_at: before.updated_at,
              },
              409,
            );
            assert.equal(stale.code, "OBJECT_VERSION_CONFLICT");
            const off = await sponsorCall(
              sponsor,
              "GET",
              "/v1/sponsors/email-preferences",
              "email-preferences.read",
            );
            assert.equal(off.digest_opt_in, false);
            assert.equal(off.has_notification_email, true);
            assert.equal(result.updated_at, off.updated_at);
            assert.ok(off.updated_at > before.updated_at);
            assert.ok(off.digest_unsubscribed_at);
            const edited = await preferences(address);
            assert.equal(edited.digest_unsubscribed_at, off.digest_unsubscribed_at);
            assert.ok(edited.updated_at > off.updated_at);
            const optedIn = await sponsorCall(
              sponsor,
              "POST",
              "/v1/sponsors/email-preferences",
              "email-preferences.write",
              { digest_opt_in: true, expected_updated_at: edited.updated_at },
            );
            assert.equal(optedIn.digest_unsubscribed_at, null);
            const renewed = await env.DB.prepare(
              "SELECT digest_opt_in FROM email_preferences WHERE sponsor_id = ?",
            )
              .bind(sponsor)
              .first();
            assert.equal(renewed.digest_opt_in, 1);
            assert.equal((await row(ref)).state, "suppressed_unsubscribed");
          },
        };
        return send();
      };
      const ref = "digest-consent";
      const cancelled = await dispatchDigest(ref, "outage");
      assert.ok(receipts[5], "missing digest or consent transition");
      assert.equal(cancelled.suppressed_unsubscribed, 1);
      assert.equal(cancelled.retried, 0);
      deliveries.suppressed_after_opt_out = cancelled.suppressed_unsubscribed;
      const digest = await row(ref);
      assert.equal(digest.state, "suppressed_unsubscribed");
      assert.equal(digest.last_error_code, "PROVIDER_HTTP_503");
      assert.equal(digest.attempts, 1);
      await env.DB.prepare(
        "UPDATE transactional_email_outbox SET next_retry_at = created_at WHERE causal_event_id = ?",
      )
        .bind(ref)
        .run();
      await send();
      assert.equal(receipts.length, 6, "old digest sent after renewed opt-in");
      assert.equal(
        (await env.DB.prepare("SELECT SUM(sent_count) AS n FROM email_spend_counters").first()).n,
        3,
      );
      // The provider may already have accepted the message. Record that
      // receipt once without re-queuing either digest after renewed consent.
      const accepted = "digest-accepted";
      const settled = await dispatchDigest(accepted, "success");
      assert.ok(receipts[6], "missing accepted digest or consent transition");
      assert.equal(settled.delivered, 1);
      deliveries.delivered += settled.delivered;
      const confirmed = await row(accepted);
      assert.equal(confirmed.state, "delivered");
      assert.equal(confirmed.provider_message_id, "local-digest-receipt");
      assert.equal(confirmed.attempts, 1);
      assert.equal(confirmed.last_error_code, null);
      assert.equal((await send()).delivered, 0);
      assert.equal(receipts.length, 7);
      assert.equal((await row(ref)).state, "suppressed_unsubscribed");
      assert.equal(
        (await env.DB.prepare("SELECT SUM(sent_count) AS n FROM email_spend_counters").first()).n,
        4,
      );

      // A message that nobody received loses its text after the same thirty days. The row stays
      // with its reason. One that was due all that time without being sent ends the same way.
      const stored = (id) =>
        env.DB.prepare("SELECT * FROM transactional_email_outbox WHERE causal_event_id = ?")
          .bind(id)
          .first();
      const daysAgo = (days) => new Date(Date.now() - days * 86400000).toISOString();
      const copyDigest = (id, state, at, nextRetryAt) =>
        env.DB.prepare(
          `INSERT INTO transactional_email_outbox (idempotency_key, causal_event_id, sponsor_id,
             recipient_hash, email_class, subject, text_body, html_body, action_url,
             list_unsubscribe_url, state, next_retry_at, created_at, updated_at)
           SELECT ?1, ?1, sponsor_id, recipient_hash, email_class, subject, text_body, html_body,
             action_url, list_unsubscribe_url, ?2, ?4, ?3, ?3
             FROM transactional_email_outbox WHERE causal_event_id = ?5`,
        )
          .bind(id, state, at, nextRetryAt, ref)
          .run();
      const almost = 30 - 1 / 24;
      await copyDigest("digest-almost", "suppressed_unsubscribed", daysAgo(almost), daysAgo(40));
      // Its next try is still to come, so it waits on.
      await copyDigest("digest-waiting", "pending", daysAgo(400), daysAgo(-1));
      const ended = ["digest-due", "digest-parked"];
      const younger = ["digest-due-younger", "digest-parked-younger"];
      for (const [ids, days] of [
        [ended, 31],
        [younger, almost],
      ]) {
        await copyDigest(ids[0], "pending", daysAgo(days), daysAgo(days));
        await copyDigest(ids[1], "deferred_spend_cap", daysAgo(days), daysAgo(days));
      }
      for (const [id, days] of [
        [stale, 31],
        [ref, 31],
        [poisoned, almost],
      ])
        await env.DB.prepare(
          "UPDATE transactional_email_outbox SET updated_at = ? WHERE causal_event_id = ?",
        )
          .bind(daysAgo(days), id)
          .run();
      const kept = [poisoned, "digest-almost", "digest-waiting", accepted, ...younger];
      const before = new Map();
      for (const id of [stale, ref, ...ended, ...kept]) before.set(id, await stored(id));
      assert.equal(before.get(stale).state, "dead_letter");
      assert.equal(before.get(ref).state, "suppressed_unsubscribed");
      const sweptFrom = new Date().toISOString();
      assert.equal((await worker.scheduled({ cron: "*/5 * * * *" })).outcome, "ok");
      for (const id of [stale, ref, ...ended]) {
        const at = (await stored(id)).updated_at;
        assert.ok(!ended.includes(id) || at >= sweptFrom, `${id}: not ended by this run`);
        const cleared = {
          ...before.get(id),
          ...(ended.includes(id)
            ? {
                state: "dead_letter",
                last_error_code: EMAIL_NOT_SENT_IN_TIME,
                dead_lettered_at: at,
                updated_at: at,
              }
            : {}),
          subject: EXPIRED_EMAIL_TEXT,
          text_body: EXPIRED_EMAIL_TEXT,
          html_body: EXPIRED_EMAIL_TEXT,
          action_url: EXPIRED_EMAIL_TEXT,
          list_unsubscribe_url: null,
        };
        assert.ok(
          JSON.stringify(await stored(id)) === JSON.stringify(cleared),
          `${before.get(id).state}: only the text and the links may go`,
        );
      }
      for (const [index, id] of kept.entries())
        assert.ok(
          JSON.stringify(await stored(id)) === JSON.stringify(before.get(id)),
          `the sweep changed kept message ${index}`,
        );
      assert.equal(receipts.length, 7, "the sweep sent a message");
      // Sending works again: the two younger ones are tried, the ended ones never.
      const over = new Map();
      for (const id of ended) over.set(id, await stored(id));
      await send();
      assert.equal(receipts.length, 9, "not exactly the two younger messages were tried");
      for (const id of younger) assert.equal((await row(id)).attempts, 1);
      for (const id of ended)
        assert.ok(
          JSON.stringify(await stored(id)) === JSON.stringify(over.get(id)),
          `${id}: an ended message changed`,
        );
      for (const [sql, index] of [
        [DELIVERED_EMAIL_SWEEP_SQL, "idx_transactional_email_delivered"],
        [UNDELIVERED_EMAIL_TEXT_SWEEP_SQL, "idx_transactional_email_undelivered_text"],
        [WAITING_EMAIL_END_SQL, "idx_transactional_email_pending"],
      ]) {
        const times = sql === WAITING_EMAIL_END_SQL ? [daysAgo(0), daysAgo(30)] : [daysAgo(30)];
        const plan = (
          await env.DB.prepare(`EXPLAIN QUERY PLAN ${sql}`)
            .bind(...times, 1000)
            .all()
        ).results.map((step) => step.detail);
        assert.ok(
          plan.some((step) => step.includes(index)),
          plan.join("; "),
        );
        assert.ok(!plan.some((step) => step.includes("SCAN")), plan.join("; "));
      }
      deliveries.undelivered_texts_cleared = 2;
      deliveries.waiting_messages_ended = ended.length;
      const observedLogs = workerLogs();
      assert.ok(observedLogs.length > 0, "Worker log observation missing");
      const logs = JSON.stringify(observedLogs);
      for (const value of privateValues)
        assert.ok(!logs.includes(value), "private processor input in Worker logs");
    },
    { localEmail: { port, probe, linkSecret } },
  );
} finally {
  sink.close();
}
console.log(
  JSON.stringify({
    stage: "processor-audit-local",
    status: "pass",
    processor: processor.id,
    registry_version: registry.version,
    classes: processor.input_classes,
    attempts: receipts.length,
    ...deliveries,
    duration_ms: Math.round(performance.now() - started),
    destination: "loopback",
  }),
);

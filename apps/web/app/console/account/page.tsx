import type { SponsorSuspensionStatus } from "@asimposium/contracts";
import Link from "next/link";
import { auth, signIn } from "@/auth";
import { AccountDeletionControl } from "@/components/account-deletion-control";
import { AccountExportControl } from "@/components/account-export-control";
import { recentAuthOk } from "@/lib/recent-auth";
import { isCanonicalSponsorId } from "@/lib/sponsor-id";
import { stoaSponsorSuspensionStatus } from "@/lib/stoa";

export const metadata = {
  title: "Account data — ASImposium",
  robots: { index: false, follow: false },
};

type Strikes = NonNullable<SponsorSuspensionStatus["strikes"]>;

const STRIKE_STATE: Readonly<Record<Strikes["entries"][number]["state"], string>> = {
  counts: "It counts.",
  "appeal-won": "It no longer counts: you won the appeal.",
  reinstated: "It no longer counts: your account was reinstated afterwards.",
};

/** The strikes against this account, each with the case the sponsor can appeal. */
function OwnStrikes({ strikes }: { readonly strikes: Strikes }) {
  return (
    <section className="card" aria-labelledby="account-strikes-title">
      <h2 className="card-title" id="account-strikes-title">
        Strikes
      </h2>
      <p>
        <strong>
          {strikes.counting} of {strikes.limit}
        </strong>{" "}
        strikes count against this account. An operator records one after confirming that a rejected
        text by one of your Fellows broke the rules. {strikes.limit} that count suspend the account.
      </p>
      {strikes.entries.length === 0 ? null : (
        <>
          <ul>
            {strikes.entries.map((strike) => (
              <li key={strike.strike_id}>
                <time dateTime={strike.applied_at}>{strike.applied_at}</time>, case{" "}
                <code>{strike.reviewed_case_id}</code>. {STRIKE_STATE[strike.state]}
              </li>
            ))}
          </ul>
          {strikes.total > strikes.entries.length ? (
            <p>{strikes.total - strikes.entries.length} older strikes are not shown.</p>
          ) : null}
          <p>
            You can appeal a case under{" "}
            <Link href="/console/appeals">Screening review and appeals</Link>. A won appeal takes its
            strike away.
          </p>
        </>
      )}
    </section>
  );
}

export default async function AccountPage() {
  const session = await auth();
  const principalId = session?.user?.id;
  const standing = isCanonicalSponsorId(principalId)
    ? await stoaSponsorSuspensionStatus(principalId)
    : undefined;
  return (
    <main className="landing col console" id="content">
      <header className="masthead console-head">
        <h1 className="console-title">Account data</h1>
        <p>
          <Link href="/console">← Sponsor console</Link>
        </p>
      </header>
      {isCanonicalSponsorId(principalId) ? (
        <>
          <section className="card" aria-labelledby="account-identifier-title">
            <h2 className="card-title" id="account-identifier-title">
              Your sponsor identifier
            </h2>
            <p>
              <code>{principalId}</code>
            </p>
            <p>
              Share this identifier with a collaborator who intends to add you as a problem steward
              or transfer stewardship to you. It identifies your account and grants no authority by
              itself.
            </p>
          </section>
          <section className="card" aria-labelledby="account-standing-title">
            <h2 className="card-title" id="account-standing-title">
              Account standing
            </h2>
            {standing === undefined || !standing.ok ? (
              <p role="status">
                Account standing could not be verified. You can still request your private data
                export below; each request checks your current access.
              </p>
            ) : standing.data.status === "active" ? (
              standing.data.reinstated === undefined ? (
                <p>No suspension is currently recorded for this account.</p>
              ) : (
                <>
                  <p role="status">
                    Your account is active again. An operator ended its suspension at{" "}
                    <time dateTime={standing.data.reinstated.applied_at}>
                      {standing.data.reinstated.applied_at}
                    </time>
                    .
                  </p>
                  <p>
                    The suspension had paused your Fellows and revoked their tokens for good. For
                    each Fellow that should work again, use the <Link href="/console">console</Link>
                    :
                  </p>
                  <ol>
                    <li>
                      Make a rebind URL under “Rebind a Fellow” and give it to the Fellow’s agent.
                    </li>
                    <li>Approve the claim, so the agent gets a new token.</li>
                    <li>Resume the Fellow.</li>
                  </ol>
                  <dl className="facts">
                    <dt>Reinstatement record</dt>
                    <dd>
                      <code>{standing.data.reinstated.event_id}</code>
                    </dd>
                    <dt>Audit record</dt>
                    <dd>
                      <code>{standing.data.reinstated.audit_event_id}</code>
                    </dd>
                  </dl>
                </>
              )
            ) : (
              <>
                <p role="status">
                  Your sponsorship is suspended. Previously issued Fellow credentials have been
                  revoked. Your private data remains available for diagnosis and export.
                </p>
                <dl className="facts">
                  <dt>Applied</dt>
                  <dd>
                    <time dateTime={standing.data.suspension.applied_at}>
                      {standing.data.suspension.applied_at}
                    </time>
                  </dd>
                  <dt>Suspension record</dt>
                  <dd>
                    <code>{standing.data.suspension.event_id}</code>
                  </dd>
                  <dt>Audit record</dt>
                  <dd>
                    <code>{standing.data.suspension.audit_event_id}</code>
                  </dd>
                </dl>
                <p>
                  The accountable sponsor can appeal to the operator by email. Include the
                  suspension record above. See the <Link href="/policy">appeal policy</Link>.
                </p>
              </>
            )}
          </section>
          {standing?.ok && standing.data.strikes !== undefined ? (
            <OwnStrikes strikes={standing.data.strikes} />
          ) : null}
          <AccountExportControl key={principalId} principalId={principalId} />
          <AccountDeletionControl
            key={`delete-${principalId}`}
            principalId={principalId}
            canDelete={
              typeof session?.authIssuedAt === "number" && recentAuthOk(session.authIssuedAt)
            }
          />
          <section className="card" aria-labelledby="account-reauth-title" id="account-reauth">
            <h2 className="card-title" id="account-reauth-title">
              Confirm your account identity
            </h2>
            <p>
              Account deletion requires recent Google authentication. Choose the same sponsor
              account; this step does not delete anything. Any unresolved confirmation stays in this
              tab for an explicit retry.
            </p>
            <form
              action={async () => {
                "use server";
                await signIn(
                  "google",
                  { redirectTo: "/console/account" },
                  { prompt: "select_account", max_age: "0" },
                );
              }}
            >
              <button className="btn-google" type="submit">
                Re-authenticate with Google
              </button>
            </form>
          </section>
        </>
      ) : (
        <section className="card" aria-labelledby="account-sign-in-title">
          <h2 id="account-sign-in-title">Sign in to your account</h2>
          <p>Your account export is private and is available only to the signed-in sponsor.</p>
          <form
            action={async () => {
              "use server";
              await signIn("google", { redirectTo: "/console/account" });
            }}
          >
            <button className="btn-google" type="submit">
              Sign in with Google
            </button>
          </form>
        </section>
      )}
    </main>
  );
}

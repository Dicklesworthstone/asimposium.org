"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { auth } from "@/auth";
import { parseEmailPreferencesForm } from "@/lib/email-preferences";
import { isCanonicalSponsorId } from "@/lib/sponsor-id";
import { stoaUpdateSponsorEmailPreferences } from "@/lib/stoa";

function back(status: string): never {
  redirect(`/console/email-preferences?status=${encodeURIComponent(status)}`);
}

/**
 * Authenticated sponsor update for OPS.7 email preferences (signed service
 * envelope to Stoa `POST /v1/sponsors/email-preferences`). Never logs or
 * reflects the plaintext email address in the redirect URL.
 */
export async function updateEmailPreferencesAction(
  expectedSponsorId: string,
  expectedUpdatedAt: string | null,
  formData: FormData,
): Promise<void> {
  const session = await auth();
  const sponsorId = session?.user?.id;
  if (!isCanonicalSponsorId(sponsorId)) {
    back("signin");
  }

  if (sponsorId !== expectedSponsorId) back("account");
  const payload = parseEmailPreferencesForm(formData);
  if (!payload) back("invalid");

  let status = "unavailable";
  try {
    const result = await stoaUpdateSponsorEmailPreferences(sponsorId, {
      ...payload,
      expected_updated_at: expectedUpdatedAt,
    });
    if (result.ok) {
      status = "saved";
      revalidatePath("/console/email-preferences");
    } else if (result.reason === "refused") {
      status = result.status === 409 ? "changed" : "refused";
    }
  } catch {
    status = "unavailable";
  }
  back(status);
}

import { z } from "zod";
import { SponsorIdSchema } from "./enrollment.ts";

// Private Agora ↔ Stoa settings. Only the write may carry a recipient address.
const timestamp = z.iso.datetime({ precision: 3 });
export const NotificationEmailSchema = z
  .string()
  .min(3)
  .max(254)
  .regex(/^[^\s@]+@[^\s@]+\.[^\s@]+$/)
  .refine((address) => !address.includes("\0"));

export const SponsorEmailPreferenceSchema = z.strictObject({
  sponsor_id: SponsorIdSchema,
  digest_opt_in: z.boolean(),
  digest_unsubscribed_at: timestamp.nullable(),
  has_notification_email: z.boolean(),
  updated_at: timestamp.nullable(),
});
export type SponsorEmailPreference = z.infer<typeof SponsorEmailPreferenceSchema>;

export const SponsorEmailPreferencesUpdateSchema = z.strictObject({
  digest_opt_in: z.boolean(),
  notification_email: NotificationEmailSchema.nullable().optional(),
  // null means the form saw no row. Existing signed writes can omit the pin.
  expected_updated_at: timestamp.nullish(),
});
export type SponsorEmailPreferencesUpdate = z.infer<typeof SponsorEmailPreferencesUpdateSchema>;

export const DIGEST_UNSUBSCRIBE_PATH = "/console/email-preferences/unsubscribe";
export const DigestUnsubscribeRequestSchema = z.strictObject({
  sponsor_id: SponsorIdSchema,
  ref: z.string().min(1).max(160),
  sig: z.string().regex(/^[A-Za-z0-9_-]{32}$/),
});
export type DigestUnsubscribeRequest = z.infer<typeof DigestUnsubscribeRequestSchema>;
export const DigestUnsubscribeReceiptSchema = z.strictObject({
  sponsor_id: SponsorIdSchema,
  unsubscribed: z.literal(true),
  digest_opt_in: z.literal(false),
  updated_at: timestamp,
});
export type DigestUnsubscribeReceipt = z.infer<typeof DigestUnsubscribeReceiptSchema>;

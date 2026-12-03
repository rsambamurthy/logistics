// Input checks (zod, through the Integrata server kit's `validate`) for sign-in, accounts and Administration routes.
// Business routes (RFQs, quotes, jobs…) are still checked in their services; they move here route by route.
import { z } from '@integrata/server-kit';

const text = (max) => z.string().trim().max(max, `At most ${max} characters`);
const optText = (max) => z.union([text(max), z.null()]).optional();
const email = z.string().trim().toLowerCase().max(200).email('Enter a valid email address');
const password = z.string().min(8, 'Use a password of at least 8 characters').max(200);
const roleKey = z.string().trim().min(1).max(60).regex(/^[a-z0-9_]+$/, 'Unknown role');
const port = z.union([z.coerce.number().int().min(1).max(65535), z.literal(''), z.null()]).optional();
const flag = z.boolean().optional();

export const LoginBody = z.object({ email: z.string().trim().max(200), password: z.string().max(200) });
export const CodeBody = z.object({ code: z.string().trim().min(6, 'Enter the 6-digit code').max(20) });
export const SignupBody = z.object({ company: text(120).min(1, 'Enter your company name'), name: optText(120), email, password, country: z.string().trim().length(2).optional() });
export const ForgotBody = z.object({ email: z.string().trim().max(200) });
export const TokenBody = z.object({ token: z.string().trim().min(10).max(500) });
export const ResetBody = TokenBody.extend({ password });

export const NewUser = z.object({ email, name: optText(120), role: roleKey.optional(), roles: z.array(roleKey).max(20).optional() });
export const EditUser = z.object({ email: email.optional(), name: text(120).optional(), role: roleKey.optional(), roles: z.array(roleKey).max(20).optional() });
export const RoleBody = z.object({ name: text(60).min(1, 'Give the role a name'), description: optText(300), permissions: z.array(z.string().max(60)).max(200).default([]) });

export const SecurityBody = z.object({ require_mfa: z.boolean() });
export const IntegrataBody = z.object({ password_login: z.enum(['everyone', 'admins', 'off']) });
export const DisableMfaBody = z.object({ password: z.string().max(200), code: z.string().trim().max(20) });

export const MailboxBody = z.object({
  label: optText(80), from_name: optText(120), from_email: z.union([email, z.literal(''), z.null()]).optional(),
  reply_to: z.union([email, z.literal(''), z.null()]).optional(), cc: optText(500), bcc: optText(500),
  signature: optText(5000), subject_template: optText(300),
  reminder_hours: z.union([z.coerce.number().int().min(0).max(24 * 30), z.literal(''), z.null()]).optional(),
  max_reminders: z.union([z.coerce.number().int().min(0).max(20), z.literal(''), z.null()]).optional(),
  smtp_host: optText(200), smtp_port: port, smtp_secure: flag, smtp_user: optText(200), smtp_pass: z.string().max(500).optional(),
  imap_host: optText(200), imap_port: port, imap_secure: flag, imap_user: optText(200), imap_pass: z.string().max(500).optional(), imap_folder: optText(200),
  is_default: flag, active: flag,
});

export const ProjectionList = z.object({ status: z.enum(['expected', 'ready', 'shipped', 'cancelled']).optional(), page: z.coerce.number().int().min(1).default(1) });
export const ProjectionStatus = z.object({ status: z.enum(['expected', 'ready', 'shipped', 'cancelled']) });
export const KeyBody = z.object({ name: text(80).min(2, 'Give the key a name'), customer_id: z.coerce.number().int().positive().nullable().optional() });
export const LinkBody = z.object({ name: text(120).min(2, 'Give the link a name'), customer_id: z.union([z.coerce.number().int().positive(), z.null()]).optional() });

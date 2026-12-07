import { z } from 'zod';
import {
  EMAIL_MAX_LENGTH,
  INDIVIDUAL_PASSWORD_MAX_LENGTH,
  INDIVIDUAL_PASSWORD_MIN_LENGTH,
  PASSWORD_MAX_LENGTH,
  PASSWORD_MIN_LENGTH,
  USERNAME_MAX_LENGTH,
  validateUserPassword,
} from './password';

export const CreateSessionRequestSchema = z
  .object({
    username: z.string().min(1).max(EMAIL_MAX_LENGTH),
    password: z.string().min(1).max(PASSWORD_MAX_LENGTH),
  })
  .strict();

export const RegisterUserRequestSchema = z
  .object({
    displayName: z.string().trim().min(1, 'Please enter your full name.').max(160),
    email: z.string().trim().min(3, 'Please enter a valid email address.').max(EMAIL_MAX_LENGTH),
    username: z.string().trim().max(USERNAME_MAX_LENGTH).optional(),
    password: z
      .string()
      .min(
        INDIVIDUAL_PASSWORD_MIN_LENGTH,
        `Password must be at least ${INDIVIDUAL_PASSWORD_MIN_LENGTH} characters and include at least one uppercase letter and one number.`,
      )
      .max(
        INDIVIDUAL_PASSWORD_MAX_LENGTH,
        `Password must not exceed ${INDIVIDUAL_PASSWORD_MAX_LENGTH} characters.`,
      )
      .superRefine((val, ctx) => {
        try {
          validateUserPassword(val);
        } catch (err) {
          ctx.addIssue({
            code: 'custom',
            message:
              err instanceof Error
                ? err.message
                : 'Password must include at least one uppercase letter and one number.',
          });
        }
      }),
  })
  .strict();

export const SessionResponseSchema = z
  .object({
    authenticated: z.literal(true),
    displayName: z.string(),
    absoluteExpiresAt: z.string().datetime(),
    workspaceId: z.string().uuid().optional(),
    workspaceName: z.string().optional(),
    workspaceKind: z.enum(['personal', 'shared']).optional(),
    role: z.enum(['owner', 'editor', 'viewer']).optional(),
    isAdmin: z.boolean().optional(),
    canUsePaidModels: z.boolean().optional(),
  })
  .strict();

export type CreateSessionRequest = z.infer<typeof CreateSessionRequestSchema>;
export type RegisterUserRequest = z.infer<typeof RegisterUserRequestSchema>;
export type SessionResponse = z.infer<typeof SessionResponseSchema>;

export const BootstrapCredentialRequestSchema = z
  .object({
    username: z.string().min(1).max(USERNAME_MAX_LENGTH),
    displayName: z.string().trim().min(1).max(160).optional(),
    password: z.string().min(PASSWORD_MIN_LENGTH).max(PASSWORD_MAX_LENGTH),
  })
  .strict();

export const BootstrapCredentialResponseSchema = z
  .object({
    configured: z.literal(true),
    username: z.string(),
    displayName: z.string(),
    credentialVersion: z.number().int().positive(),
  })
  .strict();

export type BootstrapCredentialRequest = z.infer<typeof BootstrapCredentialRequestSchema>;
export type BootstrapCredentialResponse = z.infer<typeof BootstrapCredentialResponseSchema>;


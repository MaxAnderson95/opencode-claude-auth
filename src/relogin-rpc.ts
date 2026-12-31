import { createHash } from "node:crypto"
import type { Credential } from "@opencode/plugin"
import type { Rpc } from "@opencode/plugin/rpc"

export const LOGIN_OPTIONS = [
  {
    value: "auto",
    label: "Automatic",
    description: "Browser callback; paste a code over SSH",
  },
  {
    value: "manual",
    label: "Paste code",
    description: "Sign in from a browser on another machine",
  },
  {
    value: "local",
    label: "Local callback",
    description: "Always use the localhost callback",
  },
] as const

export interface ReloginInput {
  credentialID: string
  fingerprint: string
  loginMode: "auto" | "manual" | "local"
}

export interface ReloginAttempt {
  id: string
  mode: "auto" | "code"
  url: string
  instructions: string
}

export interface ReloginCommit {
  /** The new credential, when the TUI has to save it. */
  credential?: Credential.OAuth
}

export function credentialFingerprint(
  credential: Pick<Credential.OAuth, "access" | "refresh" | "expires"> & {
    methodID: string
  },
): string {
  return createHash("sha256")
    .update(
      JSON.stringify([
        credential.methodID,
        credential.access,
        credential.refresh,
        credential.expires,
      ]),
    )
    .digest("hex")
}

const ID = { type: "string", minLength: 1 } as const
const EMPTY = { type: "object", additionalProperties: false } as const
const ERRORS = { failed: EMPTY } as const
const ATTEMPT_INPUT = {
  type: "object",
  properties: { id: ID },
  required: ["id"],
  additionalProperties: false,
} as const

export const ReloginRpc = {
  id: "opencode-claude-auth.relogin",
  methods: {
    begin: {
      input: {
        type: "object",
        properties: {
          credentialID: ID,
          fingerprint: { type: "string", minLength: 64, maxLength: 64 },
          loginMode: { enum: ["auto", "manual", "local"] },
        },
        required: ["credentialID", "fingerprint", "loginMode"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          id: ID,
          mode: { enum: ["auto", "code"] },
          url: ID,
          instructions: { type: "string" },
        },
        required: ["id", "mode", "url", "instructions"],
        additionalProperties: false,
      },
      errors: ERRORS,
    },
    complete: {
      input: {
        ...ATTEMPT_INPUT,
        properties: { id: ID, code: { type: "string" } },
      },
      output: EMPTY,
      errors: ERRORS,
    },
    commit: {
      input: ATTEMPT_INPUT,
      output: {
        type: "object",
        properties: { credential: { type: "object" } },
        additionalProperties: false,
      },
      errors: ERRORS,
    },
    cancel: { input: ATTEMPT_INPUT, output: EMPTY, errors: ERRORS },
  },
  events: {},
} as const satisfies Rpc.PortableDefinition

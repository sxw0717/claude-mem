# RBAC foundation — Phase 1

This change is the first RBAC foundation layer, not a claim that end-user login or membership enforcement is complete.

## What is implemented

- The Postgres API-key verifier now copies the verified `actor_id` into the trusted request auth context.
- Audit attribution reuses that verified context instead of performing a second database lookup.
- Newly delegated read-only API keys preserve the caller's actor identity. Legacy keys without an actor fall back to their key ID.
- The team repository now exposes member lookup/listing, role updates and member removal.
- Role capabilities are explicit: owner/admin can manage membership; owner/admin/member can write; all four roles can read.
- Ordinary role updates and removals cannot demote or delete an owner. Ownership transfer needs its own atomic workflow.

## Important security boundary

The current Postgres API-key auth flow does not authenticate a human user: `AuthContext.userId` remains null. `actorId` is a trusted API-key attribution value, not proof of an employee identity. Existing API-key issuance may still use service actors. Therefore this commit does **not** yet enforce `team_members` on every memory request and must not be described as complete employee-level RBAC.

Before enabling employee membership enforcement, the next implementation step must add a first-admin bootstrap and a real identity binding (for example SSO/OIDC subject → stable internal user ID), then authorize each request against team membership and project membership. The bootstrap must be one-time, secret-protected, audited and disabled after use. Do not infer a human identity from a client-supplied header or request body.

## Role policy

| Role | Read team memories | Write team memories | Manage members/projects |
|---|---:|---:|---:|
| owner | yes | yes | yes |
| admin | yes | yes | yes |
| member | yes | yes | no |
| viewer | yes | no | no |

Project-scoped API keys remain constrained by the project ID on the verified key. Team-scoped keys remain constrained by the team ID on the verified key. Request parameters must never widen either scope.

## Next work

1. One-time first-owner bootstrap and user identity mapping.
2. Team membership management API with owner/admin checks.
3. Project-level role/visibility policy and revocation tests.
4. Only then enable membership checks for memory read/write endpoints by default.

# MarksAI per-installation credential contract (#316)

The trusted Portal credential and rotation endpoints return `api_key`, `host_id`,
`plan`, `quota_scope`, and `daily_limit_usd`. The host must match the installation
ID, the scope must be `per_installation`, and the plan must be `default` or `full`.

| Plan | `daily_limit_usd` | Meaning |
| --- | --- | --- |
| `default` | finite number from 0 through 10000 | Daily USD cap (e.g. 0.25); zero is a numeric cap. |
| `full` | `null` | No daily USD cap per installation. |
| `full` | finite number from 0 through 10000 | Explicit numeric cap (backward-compatible). |

A missing limit, invalid plan, nonnumeric value other than the explicit full/null
case, negative value, or out-of-range number is invalid. Reject malformed Portal
metadata before storing the secret. Apply the same validation on persisted
metadata (`dailyLimitUsd`) after restart. Invalid persisted metadata is not
presented as unlimited. A disconnected or metadata-unavailable status may also
carry a null limit; only a connected status with validated full plan and host
identifies the unlimited case. The UI shows the host and unlimited daily quota
without exposing the API key. Provider-side quota enforcement is unchanged.

Regression fixtures use synthetic credentials and mocked Portal responses, not
live account data. Both issuance and persisted metadata reload are covered.

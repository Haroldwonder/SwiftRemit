---
"@swiftremit/sdk": patch
---

Correct the error codes to match the current contract. Decode code 86 as `InvalidExpiry`, 87 as `AdminProposalExpired`, 88 as `ProcessingTimeoutNotReached`, and 89 as `TokenNotSep41`.

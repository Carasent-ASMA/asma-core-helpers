# asma-core-helpers

Core helper utilities for ASMA applications. This package provides shared utilities, type definitions, and helper functions used across the ASMA ecosystem.

> **Note:** This package was formerly known as `asma-helpers`. It has been renamed to `asma-core-helpers` and migrated from Bitbucket to GitHub.

## Installation

```bash
pnpm add asma-core-helpers
```

## Usage

```typescript
import { history, isAdcuris, getParamByName } from 'asma-core-helpers/lib'
import { ActorTypes, ActivityStatuses } from 'asma-core-helpers'
import { parsePhoneNr, toE164, isValidPhone } from 'asma-core-helpers/phone'
```

### The `http-errors` subpath

Use this entry point for HTTP error messages without initializing browser,
environment or authentication helpers. It exports `_getServerErrorMessage`,
`_processServerError`, `readHttpErrorBody` and the `HttpErrorMessageOptions` type.

```typescript
import {
    _getServerErrorMessage,
    readHttpErrorBody,
    type HttpErrorMessageOptions,
} from 'asma-core-helpers/http-errors'

async function refusalText(response: Response): Promise<string> {
    const body = await readHttpErrorBody(response)
    const options: HttpErrorMessageOptions = { locale: 'nb-NO' }
    return _getServerErrorMessage({ status: response.status, body }, options)
}
```

Pass the complete error to the formatter, including its HTTP status and body;
passing only `error.message` loses the server's public reason and validation
constraints. Axios errors can be passed directly. For a raw `fetch` response,
use the example above and retain the original response for diagnostics.

- `_getServerErrorMessage(error, options)` returns display text without logging.
- `_processServerError(error, options)` also logs the original error to the console.
  It retains full public reasons and validation constraints; unstructured legacy
  text keeps the historical 250-character limit.
- A readable `publicMessage` is explicit public copy. Its presence with `null`
  or unreadable content selects a status-based fallback, even if other fields
  resemble validation. A diagnostic `message` in a modern error envelope is
  not public copy. Existing Auth, Storage, GraphQL and Laravel compatibility
  adapters remain supported; this formatter is not a general-purpose log sanitizer.
- GraphQL errors can carry the same public intent in `extensions.publicMessage`.
  A string keeps the complete public reason; `null` or unreadable content selects
  recovery text from `extensions.statusCode` and the caller UI locale. This works
  for direct GraphQL errors and urql responses with HTTP 200 or 400. Existing
  GraphQL errors without that field keep their legacy display behavior.
- Hono/Zod issues, including `details.issues`, and Laravel validation maps retain
  their field paths and actual constraints. The formatter supplies recovery text
  for HTTP and recognized network, timeout and interrupted-request failures.
  Native JavaScript and DOM exception diagnostics also use localized recovery text;
  recognized transport failures keep their specific copy. Original errors remain intact.
  Plain application `Error` messages and explicit public HTTP reasons stay supported.
- `locale` selects English by default or Norwegian Bokmål for `no`/`nb`, including
  regional forms such as `nb-NO`. Other languages fall back to English. Public
  copy from the server is not translated.

`readHttpErrorBody` decodes JSON or text from a `Response`, `Blob` or string.
Response/Blob decoding accepts UTF-8 text/JSON or an absent content type and is
limited to 1 MiB. Binary, unreadable and oversized bodies are returned unchanged;
a `Response` is cloned so its original body is not consumed. Existing objects
are passed through. The helper has no separate time limit: the caller owns
request cancellation. Retain the original error/response and format the returned
body with its real status.

The package root continues to include browser/authentication initialization.
Import this subpath when only error formatting is needed.

### The `phone` subpath

Phone numbers live behind their own entry point and are **never** re-exported from the
root barrel. The subpath carries `libphonenumber-js` and its metadata, so exporting it
from the barrel would put that weight into every consumer that only wanted an enum.

```typescript
import { parsePhoneNr, toE164, isValidPhone, phoneTelHref } from 'asma-core-helpers/phone'

// One canonicaliser for every writer and the backfill, so runtime and migration agree.
// The region is an explicit input, applied where a value enters the system and only
// when the input carries no `+` — never an implicit `+47` prefix.
const parsed = parsePhoneNr('45456565', 'NO')
// → { ok: true, e164: '+4745456565', country: 'NO', callingCode: '47' }

// A value that is not a real number under that region is reported, never rewritten
// into something plausible.
parsePhoneNr('12345678', 'NO') // → { ok: false, reason: 'INVALID', input: '12345678' }
```

The stored form is bare E.164 (`+4748012345`). The `tel:` scheme belongs to the render of
a click-to-call link and is produced by `phoneTelHref`, never written to a field.

The read-only helpers refuse the same values the parser does, so nothing is invented at the
last moment either. `'0701234567'` is a Swedish mobile written nationally, and under `NO` it
is not a number — it stays readable and dialable, but as itself:

```typescript
formatPhoneForDisplay('0701234567', 'NO') // → '0701234567', shown as stored, not '+47 0701234567'
phoneTelHref('0701234567', 'NO') // → 'tel:0701234567', the stored digits, not 'tel:+470701234567'
phoneTelHref('ana@example.com') // → '', so the caller renders text instead of a link
```

A number the plan confirms is canonicalised (`'48012345'` under `NO` → `tel:+4748012345`);
anything else is linked verbatim, so the dialer opens with the digits a therapist would have
read off the field rather than with a country we composed for them.

## Features

-   **Environment utilities**: Environment detection, URL helpers, domain utilities
-   **Authentication**: Service authentication bindings and helpers
-   **History management**: Browser history utilities
-   **Type definitions**: Shared TypeScript types and enums
-   **State management**: MST (MobX State Tree) helpers
-   **Data utilities**: Validation, formatting, and transformation helpers
-   **Phone numbers** (`/phone`): country-aware parsing, validation and E.164 canonicalisation
-   **HTTP errors** (`/http-errors`): pure public-message formatting and bounded body decoding

## Trusted guardian metadata

The Auth metadata `legal_guardian` object can include an optional `user_id` for the trusted guardian platform identity. This is separate from the legacy combined guardian identifier in JWT claims.

Producers must omit `user_id` when the identity is not proven. Consumers must accept its absence and must not infer it from a name, personal number or legacy combined identifier. Existing metadata producers remain compatible because the property is optional.

Adding this type does not cause Auth to issue the field and does not enable guardian features. The Auth producer and each consumer require their own verified rollout.

## Development

```bash
# Install dependencies
pnpm install

# Build the package
pnpm build
```

## Publishing

This package uses automated CI/CD via GitHub Actions with conventional commit-based versioning.

**The workflow automatically analyzes your commits and publishes when it detects:**

```bash
# Patch version (0.0.0 → 0.0.1) - Bug fixes
git commit -m "fix: Resolve authentication timeout"
git commit -m "perf: Improve query performance"

# Minor version (0.0.0 → 0.1.0) - New features
git commit -m "feat: Add new utility function"
git commit -m "feat(auth): Add SSO support"

# Major version (0.0.0 → 1.0.0) - Breaking changes
git commit -m "feat!: Change API response structure"
git commit -m "fix!: Remove deprecated methods"
```

**Priority**: When multiple commits are pushed:

-   Breaking changes (`!`) → **major** version bump
-   Features (`feat:`) → **minor** version bump (if no breaking changes)
-   Fixes (`fix:`, `perf:`) → **patch** version bump (if no features or breaking changes)

**Documentation releases**: A `docs:` commit is also release-worthy and selects a
patch bump. The current shared release gate reads full commit messages since the
last stable tag; it does not gate publishing by changed paths. A documentation-only
change can therefore publish a package. See the shared workflow referenced by
[the publish workflow](.github/workflows/publish.yml).

Project checkpoints still carry the tracker key, for example
`docs: ASMA-9049 Document pure HTTP error API contract`; pull-request titles start
with the tracker key. The repository retains commit messages in the squash body,
where the release gate can recognize their conventional prefixes.

**Note**: The workflow uses [conventional commit](https://www.conventionalcommits.org/) format and follows the project's commit policy (validated by lefthook pre-commit hooks).

## Migration from asma-helpers

If you're migrating from `asma-helpers`:

1. Update your `package.json`:

    ```json
    {
        "dependencies": {
            "asma-core-helpers": "^0.0.0"
        }
    }
    ```

2. Update imports in your code:

    ```typescript
    // Before
    import { ... } from 'asma-helpers'

    // After
    import { ... } from 'asma-core-helpers'
    ```

## Testing Parallel Operations

This is a test message to verify parallel AI commit message generation and git push operations work correctly with up to 20 workers. 🚀

**Update 2**: Testing after fixing GitHub workflow access and adopus-hsr-directory remote URL! ✨

## License

MIT

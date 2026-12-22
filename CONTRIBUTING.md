# Contributing to SwiftRemit

Thank you for your interest in contributing to SwiftRemit! This guide will help you get started with development, testing, and submitting contributions.

## Table of Contents

- [Code of Conduct](#code-of-conduct)
- [Getting Started](#getting-started)
- [Development Environment Setup](#development-environment-setup)
- [Project Structure](#project-structure)
- [Development Workflow](#development-workflow)
- [Coding Standards](#coding-standards)
- [Testing](#testing)
- [Commit Message Guidelines](#commit-message-guidelines)
- [Pull Request Process](#pull-request-process)
- [Issue Guidelines](#issue-guidelines)
- [Community](#community)

## Code of Conduct

We are committed to providing a welcoming and inclusive environment. Please be respectful and professional in all interactions.

## Getting Started

### Prerequisites

Before you begin, ensure you have the following installed:

- **Rust** (latest stable): [Install Rust](https://www.rust-lang.org/tools/install)
- **Node.js** (v18 or v20): [Install Node.js](https://nodejs.org/)
- **Stellar CLI**: Install via `cargo install --locked stellar-cli`
  > **Note:** The Stellar CLI was previously distributed as `soroban-cli` (binary name `soroban`).
  > It was renamed to `stellar-cli` (binary name `stellar`) in 2024.
  > If you encounter old tutorials or issue references that use `soroban contract …`, replace
  > `soroban` with `stellar` — the subcommands are identical.
- **PostgreSQL** (v15+): Required for backend services
- **Git**: [Install Git](https://git-scm.com/downloads)

### Fork and Clone

1. Fork the repository on GitHub
2. Clone your fork locally:
   ```bash
   git clone https://github.com/YOUR_USERNAME/SwiftRemit.git
   cd SwiftRemit
   ```

3. Add the upstream repository:
   ```bash
   git remote add upstream https://github.com/richardiyamura/SwiftRemit.git
   ```

## Development Environment Setup

### 1. Smart Contract (Rust)

```bash
# Install wasm32 target
rustup target add wasm32-unknown-unknown

# Build the contract
cargo build --target wasm32-unknown-unknown --release

# Run tests
cargo test
```

### 2. Backend Service (Node.js/TypeScript)

```bash
cd backend

# Install dependencies
npm install

# Copy environment template
cp .env.example .env

# Edit .env with your configuration
# Set up PostgreSQL database

# Run database migrations
psql $DATABASE_URL -f migrations/webhook_schema.sql
psql $DATABASE_URL -f migrations/anchors_catalog_schema.sql
psql $DATABASE_URL -f migrations/kyc_status_schema.sql

# Start development server
npm run dev

# Run tests
npm test
```


### 3. API Service (Node.js/TypeScript)

```bash
cd api

# Install dependencies
npm install

# Copy environment template
cp .env.example .env

# Start development server
npm run dev

# Run tests
npm test
```

### 4. Mobile App (React Native)

```bash
cd mobile

# Install dependencies
npm install

# Set up environment configuration
cp .env.example .env

# Start the development server (uses Expo)
npx expo start

# Run on iOS simulator (macOS only)
i

# Run on Android emulator
a

# Run on web
w
```

**Simulator requirements:**
- **iOS**: Xcode 14+ with iOS 14.4+ simulator (macOS only)
- **Android**: Android Studio with API 21+ emulator, or a physical device with Expo Go app

For detailed release and deployment instructions, see [mobile/RELEASE.md](mobile/RELEASE.md).

### 5. Environment Configuration

Copy the example environment files and configure them:

```bash
# Root configuration
cp .env.example .env

# Backend configuration
cp backend/.env.example backend/.env

# API configuration
cp api/.env.example api/.env

# Mobile configuration
cp mobile/.env.example mobile/.env
```

See [docs/CONFIGURATION.md](docs/CONFIGURATION.md) for detailed configuration options.

### 6. One-command local stack

Instead of steps 2-5, `make dev` (from the repo root) brings up Postgres, Jaeger, the backend,
API, frontend, Prometheus, and Grafana via `docker-compose.yml` in one step, with migrations run
automatically on container start. Run `make dev-down` to stop it, and `make verify` to run the
same lint/typecheck/test suite CI runs across every workspace. See `make help` for the full list
of targets. A [devcontainer](.devcontainer/devcontainer.json) is also available with the Rust
and Node toolchains preinstalled — open the repo in VS Code and choose "Reopen in Container".

#### Troubleshooting local failures

- **`docker compose up` fails on port conflicts** — something else on your machine is already
  bound to 5432, 3000, 3001, or 5173. Stop it, or edit the port mapping in `docker-compose.yml`.
- **Backend/API container restarts in a loop** — check `docker compose logs backend` (or `api`);
  this is almost always a migration failing against a stale `postgres_data` volume. Run
  `docker compose down -v` to reset the volume and retry.
- **Env var changes aren't picked up** — the containers read `backend/.env.example`,
  `api/.env.example`, and `frontend/.env.example` directly; edit those and
  `docker compose up --build -d` again.
- **`cargo build` fails looking for `wasm32-unknown-unknown`** — run `make install` or
  `rustup target add wasm32-unknown-unknown` first; the target isn't installed by default.
- **`stellar` CLI not found** — install it with
  `cargo install --locked stellar-cli`, per the prerequisites above.

## Project Structure

```
SwiftRemit/
├── src/                    # Rust smart contract source
│   ├── lib.rs             # Main contract implementation
│   ├── types.rs           # Data structures
│   ├── storage.rs         # Storage management
│   ├── errors.rs          # Error definitions
│   └── test.rs            # Contract tests
├── backend/               # Backend verification service
│   ├── src/               # TypeScript source
│   ├── migrations/        # Database migrations
│   └── __tests__/         # Backend tests
├── api/                   # API service
│   ├── src/               # TypeScript source
│   └── __tests__/         # API tests
├── mobile/                # React Native mobile app
│   ├── src/               # React Native source
│   ├── app.json           # Expo configuration
│   └── RELEASE.md         # Release and deployment guide
├── examples/              # Example scripts and utilities
├── docs/                  # Additional documentation
└── .github/workflows/     # CI/CD workflows
```

## Development Workflow

### Branch Naming Conventions

Use descriptive branch names following these patterns:

- `feature/description` - New features
- `fix/description` - Bug fixes
- `refactor/description` - Code refactoring
- `docs/description` - Documentation updates
- `test/description` - Test additions or modifications
- `chore/description` - Maintenance tasks

Examples:
- `feature/multi-currency-support`
- `fix/fee-calculation-overflow`
- `docs/update-api-reference`

### Making Changes

1. Create a new branch from `main`:
   ```bash
   git checkout -b feature/your-feature-name
   ```

2. Make your changes following the [coding standards](#coding-standards)

3. Write or update tests for your changes

4. Run the full test suite to ensure nothing breaks

5. Commit your changes with clear, descriptive messages

6. Push to your fork:
   ```bash
   git push origin feature/your-feature-name
   ```

## Coding Standards

### Rust (Smart Contract)

- Follow the [Rust Style Guide](https://doc.rust-lang.org/nightly/style-guide/)
- Use `cargo fmt` to format code
- Use `cargo clippy` to catch common mistakes
- Add documentation comments (`///`) for public functions
- Keep functions focused and single-purpose
- Use descriptive variable names
- Handle errors explicitly, avoid unwrap() in production code

Example:
```rust
/// Creates a new remittance with the specified parameters.
///
/// # Arguments
/// * `sender` - The address initiating the remittance
/// * `agent` - The registered agent handling the payout
/// * `amount` - The amount in USDC (must be > 0)
///
/// # Errors
/// Returns `Error::InvalidAmount` if amount is 0
/// Returns `Error::AgentNotRegistered` if agent is not approved
pub fn create_remittance(
    env: Env,
    sender: Address,
    agent: Address,
    amount: i128,
) -> Result<u64, Error> {
    // Implementation
}
```

### TypeScript (Backend/API)

- Follow [TypeScript best practices](https://www.typescriptlang.org/docs/handbook/declaration-files/do-s-and-don-ts.html)
- Use ESLint for linting: `npm run lint`
- Use meaningful variable and function names
- Add JSDoc comments for exported functions
- Prefer `async/await` over raw promises
- Use strict TypeScript configuration
- Handle errors with try/catch blocks

Example:
```typescript
/**
 * Verifies an asset against multiple trusted sources
 * @param assetCode - The asset code (e.g., "USDC")
 * @param issuer - The issuer's public key
 * @returns Verification result with trust score
 */
export async function verifyAsset(
  assetCode: string,
  issuer: string
): Promise<VerificationResult> {
  // Implementation
}
```

### General Guidelines

- Write self-documenting code with clear names
- Keep functions small and focused (< 50 lines ideally)
- Avoid deep nesting (max 3-4 levels)
- Add comments for complex logic, not obvious code
- Remove commented-out code before committing
- No console.log() in production code (use proper logging)

## Testing

### Running Tests

To run the Rust test suite and every npm workspace test script from the repository root, use `make test-all`. This target runs `cargo test` followed by `npm test --workspaces --if-present` (including API, backend, frontend, SDK, and mobile workspaces that define tests). Existing dependency and service requirements for those test scripts still apply.


#### Smart Contract Tests
```bash
# Run all Rust tests
cargo test

# Run tests with output
cargo test -- --nocapture

# Run specific test
cargo test test_name

# Run the FULL test suite including legacy tests (required before submitting a PR)
cargo test --features legacy-tests
```

> **Important:** `cargo test` alone does **not** run the complete test suite.
> The `--features legacy-tests` flag enables additional test modules that cover
> historical behaviour, deprecated code paths, and regression tests for previously
> fixed bugs. Always run `cargo test --features legacy-tests` before opening a PR
> to ensure no legacy behaviour has been broken.

#### Backend Tests
```bash
cd backend

# Run all tests
npm test

# Run specific test suite
npm run test:webhook

# Run tests in watch mode
npm run test:watch

# Run with coverage
npm test -- --coverage
```

#### API Tests
```bash
cd api

# Run all tests
npm test

# Run integration tests
npm run test:integration

# Run in watch mode
npm run test:watch
```

### Writing Tests

- Write tests for all new features
- Include both positive and negative test cases
- Test edge cases and error conditions
- Use descriptive test names that explain what is being tested
- Keep tests isolated and independent

Example test structure:
```rust
#[test]
fn test_create_remittance_success() {
    // Arrange: Set up test environment
    let env = Env::default();
    // ... setup code
    
    // Act: Execute the function
    let result = create_remittance(env, sender, agent, amount);
    
    // Assert: Verify the outcome
    assert!(result.is_ok());
    assert_eq!(remittance.status, RemittanceStatus::Pending);
}
```

### Test Coverage Requirements

- New features must have ≥ 80 % test coverage
- Bug fixes **must** include a regression test that fails before the fix and passes after
- All public contract functions must have at least one positive and one negative test
- Critical paths (payments, fees, settlement) require comprehensive edge-case coverage

## Commit Message Guidelines

We follow the [Conventional Commits](https://www.conventionalcommits.org/) specification:

### Format

```
<type>(<scope>): <subject>

<body>

<footer>
```

### Types

- `feat`: New feature
- `fix`: Bug fix
- `docs`: Documentation changes
- `style`: Code style changes (formatting, no logic change)
- `refactor`: Code refactoring
- `test`: Adding or updating tests
- `chore`: Maintenance tasks, dependency updates
- `perf`: Performance improvements
- `ci`: CI/CD changes

### Examples

```
feat(contract): add multi-currency support

Implement support for multiple stablecoins beyond USDC.
Adds token whitelisting and validation.

Closes #123
```

```
fix(backend): resolve webhook signature verification

Fix HMAC signature validation for anchor webhooks.
Previously failed due to incorrect header parsing.

Fixes #456
```

```
docs(readme): update deployment instructions

Add Windows PowerShell deployment steps and
troubleshooting section.
```

### Guidelines

- Use present tense ("add feature" not "added feature")
- Use imperative mood ("move cursor to..." not "moves cursor to...")
- First line should be ≤72 characters
- Reference issues and PRs in the footer
- Explain *what* and *why*, not *how*

## Pull Request Process

### Before Submitting

1. **Update your branch** with the latest upstream changes:
   ```bash
   git fetch upstream
   git rebase upstream/main
   ```

2. **Run all tests** and ensure they pass:
   ```bash
   cargo test --features legacy-tests   # Full Rust test suite (including legacy tests)
   cd backend && npm test               # Backend tests
   cd api && npm test                   # API tests
   ```

3. **Run linters**:
   ```bash
   cargo clippy                  # Rust linter
   cargo fmt --check             # Rust formatter
   cd backend && npm run lint    # Backend linter
   cd api && npm run lint        # API linter
   ```

4. **Update documentation** if needed:
   - Update README.md for user-facing changes
   - Update [docs/API.md](docs/API.md) for API changes
   - Add/update code comments
   - Update [docs/CONFIGURATION.md](docs/CONFIGURATION.md) for new config options

### Creating a Pull Request

1. Push your branch to your fork

2. Go to the [SwiftRemit repository](https://github.com/richardiyamura/SwiftRemit)

3. Click "New Pull Request"

4. Select your fork and branch

5. Fill out the PR template with:
   - **Title**: Clear, descriptive title following commit message format
   - **Description**: What changes were made and why
   - **Related Issues**: Link to related issues (e.g., "Closes #123")
   - **Testing**: How you tested the changes
   - **Screenshots**: If applicable (UI changes)
   - **Checklist**: Complete the PR checklist

### PR Template

GitHub automatically populates new PRs from [`.github/pull_request_template.md`](.github/pull_request_template.md).
Fill out every section — summary, linked issue, type of change, and the checklist — before requesting review.

### Review Process

1. **Automated Checks**: CI/CD will run automatically
   - Rust tests and build
   - TypeScript compilation
   - Linting and formatting
   - Test coverage
   - Security audit

2. **Code Review**: At least one maintainer will review
   - Code quality and style
   - Test coverage
   - Documentation
   - Security considerations
   - Performance implications

3. **Feedback**: Address review comments
   - Make requested changes
   - Push updates to the same branch
   - Respond to comments

4. **Approval**: Once approved, a maintainer will merge

### Required CI Checks

All PRs must pass:
- ✅ Rust fmt (`cargo fmt --check`)
- ✅ Rust clippy (`cargo clippy -- -D warnings`)
- ✅ Rust Smart Contract tests (`cargo test`)
- ✅ Backend lint + tests
- ✅ API lint + tests
- ✅ Environment Variable Validation

## Issue Guidelines

### Creating an Issue

Before creating an issue:
1. Search existing issues to avoid duplicates
2. Check if it's already fixed in `main` branch
3. Gather relevant information (error messages, logs, versions)

### Issue Types

#### Bug Report

Use the bug report template and include:
- Clear, descriptive title
- Steps to reproduce
- Expected behavior
- Actual behavior
- Environment details (OS, Node version, Rust version)
- Error messages and logs
- Screenshots if applicable

Example:
```markdown
**Title**: Fee calculation overflow for large amounts

**Description**:
When creating a remittance with amount > 1,000,000 USDC,
the fee calculation overflows and panics.

**Steps to Reproduce**:
1. Call create_remittance with amount = 2,000,000
2. Observe panic in fee calculation

**Expected**: Fee calculated correctly
**Actual**: Panic with overflow error

**Environment**:
- OS: Ubuntu 22.04
- Rust: 1.75.0
- Soroban SDK: 21.7.0
```

#### Feature Request

Include:
- Clear description of the feature
- Use case and motivation
- Proposed solution (if any)
- Alternatives considered
- Additional context

#### Question

For questions:
- Check documentation first
- Search existing issues
- Provide context about what you're trying to achieve
- Include relevant code snippets

### Issue Labels

- `bug`: Something isn't working
- `feature`: New feature request
- `documentation`: Documentation improvements
- `good first issue`: Good for newcomers
- `help wanted`: Extra attention needed
- `priority: high/medium/low`: Priority level
- `status: in progress`: Being worked on
- `status: blocked`: Blocked by dependencies

## Community

### Getting Help

- **Documentation**: Check README.md and docs/ folder
- **GitHub Issues**: Search or create an issue
- **Stellar Discord**: Join the [Stellar Discord](https://discord.gg/stellar)
- **Discussions**: Use GitHub Discussions for questions

### Communication Channels

- GitHub Issues: Bug reports and feature requests
- GitHub Discussions: General questions and discussions
- Pull Requests: Code review and technical discussions

### Recognition

Contributors will be:
- Listed in release notes
- Credited in the repository
- Mentioned in project updates

## Additional Resources

- [README.md](README.md) - Project overview
- [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md) - Deployment guide
- [docs/CONFIGURATION.md](docs/CONFIGURATION.md) - Configuration reference
- [docs/API.md](docs/API.md) - API documentation
- [Stellar Documentation](https://developers.stellar.org/)
- [Soroban Documentation](https://soroban.stellar.org/)
- [Rust Book](https://doc.rust-lang.org/book/)

## License

By contributing to SwiftRemit, you agree that your contributions will be licensed under the MIT License.

---

Thank you for contributing to SwiftRemit! 🚀

## GitHub Actions Workflow Map (issue #1737)

This inventory is generated from `.github/workflows/` and groups each workflow
by purpose. It identifies overlapping CI responsibility without deleting jobs
that may be referenced by branch-protection rules.

| Workflow | Trigger(s) | Responsibility |
| --- | --- | --- |
| [`api-coverage.yml`](.github/workflows/api-coverage.yml) | push: | Backend/API CI |
| [`audit-freeze.yml`](.github/workflows/audit-freeze.yml) | push: | Security/audit |
| [`backend-ci-consolidated.yml`](.github/workflows/backend-ci-consolidated.yml) | pull_request: | Consolidated CI |
| [`benchmark-ci.yml`](.github/workflows/benchmark-ci.yml) | push: | Performance CI |
| [`build-artifact-check.yml`](.github/workflows/build-artifact-check.yml) | pull_request: | Specialized/other |
| [`chaos-ci.yml`](.github/workflows/chaos-ci.yml) | schedule: | Specialized/other |
| [`ci-consolidated.yml`](.github/workflows/ci-consolidated.yml) | pull_request: | Consolidated CI |
| [`container-security.yml`](.github/workflows/container-security.yml) | push: | Security/audit |
| [`contract-ci-consolidated.yml`](.github/workflows/contract-ci-consolidated.yml) | push: | Consolidated CI |
| [`currency-api-ci.yml`](.github/workflows/currency-api-ci.yml) | push: | Backend/API CI |
| [`dependabot-auto-merge.yml`](.github/workflows/dependabot-auto-merge.yml) | pull_request_target: | Specialized/other |
| [`dependency-drift.yml`](.github/workflows/dependency-drift.yml) | pull_request: | Specialized/other |
| [`dependency-security.yml`](.github/workflows/dependency-security.yml) | push: | Security/audit |
| [`deploy-mainnet.yml`](.github/workflows/deploy-mainnet.yml) | workflow_dispatch: | Deployment |
| [`deploy-staging.yml`](.github/workflows/deploy-staging.yml) | push: | Deployment |
| [`docs-accuracy.yml`](.github/workflows/docs-accuracy.yml) | pull_request: | Specialized/other |
| [`docs-structure.yml`](.github/workflows/docs-structure.yml) | push: | Specialized/other |
| [`env-example-validation.yml`](.github/workflows/env-example-validation.yml) | push: | Specialized/other |
| [`frontend-snapshot-tests.yml`](.github/workflows/frontend-snapshot-tests.yml) | push: | Frontend/mobile CI |
| [`fuzz-ci.yml`](.github/workflows/fuzz-ci.yml) | pull_request: | Property/fuzz testing |
| [`ghcr-cleanup.yml`](.github/workflows/ghcr-cleanup.yml) | schedule: | Specialized/other |
| [`helm-ci.yml`](.github/workflows/helm-ci.yml) | push: | Specialized/other |
| [`key-rotation-check.yml`](.github/workflows/key-rotation-check.yml) | schedule: | Specialized/other |
| [`load-test.yml`](.github/workflows/load-test.yml) | workflow_dispatch: | Specialized/other |
| [`mainnet-checklist.yml`](.github/workflows/mainnet-checklist.yml) | pull_request: | Specialized/other |
| [`migration-tests.yml`](.github/workflows/migration-tests.yml) | push: | Specialized/other |
| [`mobile-ci.yml`](.github/workflows/mobile-ci.yml) | pull_request: | Frontend/mobile CI |
| [`monitoring-ci.yml`](.github/workflows/monitoring-ci.yml) | push: | Specialized/other |
| [`openapi-validation.yml`](.github/workflows/openapi-validation.yml) | push: | Backend/API CI |
| [`pact-contract-tests.yml`](.github/workflows/pact-contract-tests.yml) | push: | Rust/contract CI |
| [`property-tests.yml`](.github/workflows/property-tests.yml) | push: | Property/fuzz testing |
| [`publish-abi.yml`](.github/workflows/publish-abi.yml) | push: | Specialized/other |
| [`release-sbom.yml`](.github/workflows/release-sbom.yml) | release: | Release/reproducibility |
| [`release.yml`](.github/workflows/release.yml) | push: | Release/reproducibility |
| [`reproducible-build.yml`](.github/workflows/reproducible-build.yml) | push: | Release/reproducibility |
| [`sdk-ci.yml`](.github/workflows/sdk-ci.yml) | push: | Specialized/other |
| [`sdk-docs.yml`](.github/workflows/sdk-docs.yml) | push: | Specialized/other |
| [`sep24-integration-tests.yml`](.github/workflows/sep24-integration-tests.yml) | schedule: | Specialized/other |
| [`storybook-ci.yml`](.github/workflows/storybook-ci.yml) | push: | Specialized/other |
| [`testnet-integration.yml`](.github/workflows/testnet-integration.yml) | schedule: | Specialized/other |
| [`webhook-chaos-tests.yml`](.github/workflows/webhook-chaos-tests.yml) | schedule: | Specialized/other |
| [`webhook-ci.yml`](.github/workflows/webhook-ci.yml) | push: | Specialized/other |

### Overlaps and preferred ownership

- **General CI:** `ci-consolidated.yml` already checks Rust, backend, API, frontend,
  and SDK changes. Compare it with `contract-ci-consolidated.yml`,
  `backend-ci-consolidated.yml`, and any older area-specific CI workflows before
  removing duplicate jobs. Consolidated workflows should own common checks;
  specialized workflows should retain checks not covered by the main workflow.
- **Rust contract:** both the consolidated and contract-specific workflows run
  Rust formatting, linting, and tests. A future consolidation should reuse one
  job implementation instead of deleting a separately required status abruptly.
- **Advanced checks:** `property-tests.yml`, `fuzz-ci.yml`,
  `benchmark-ci.yml`, and `reproducible-build.yml` provide different forms
  of validation and should not be assumed interchangeable with unit tests.
- **Reusable workflow migration:** move common setup/test logic behind
  `workflow_call` only after comparing each workflow's event triggers, secrets,
  permissions, artifact needs, and branch protection references.

### Required checks

The intended checks are the consolidated Rust, backend, API, frontend and SDK
jobs for affected code, the contract WASM build when Rust changes, and the
benchmark regression check for benchmark-relevant pull requests. **Actual required
check names must be verified in GitHub Settings → Rules / Branch protection:**
they cannot be inferred reliably from the repository files. In particular,
do not mark path-filtered workflows as universally required without a stable
always-running gate, or documentation-only PRs can remain pending.

Inventory: **42 workflow files**. This is a workflow map and
duplication audit, not a claim that every workflow has been merged.

## Optional pre-commit formatting and lint checks

The repository ships a Git hook at `.githooks/pre-commit`. It checks **Rust formatting** (`cargo fmt --check`) if Rust files are staged, and runs **ESLint** and **Prettier** only on staged `.ts`/`.tsx` files. It does not require Husky or a repository-wide dependency installation.

Enable the hook once per local clone from the repository root:

```sh
git config core.hooksPath .githooks
```

The Rust check requires Cargo/rustfmt; TypeScript checks require Node/npm and the repository's existing ESLint dependencies. The hook invokes Prettier through npm's cache on demand rather than adding it to any `package.json` or lockfile. That first use may require network access.

**Opt out:** run `git config --unset core.hooksPath` to stop using the hook in this clone, or set the environment variable `SKIP_SWIFTREMIT_HOOKS=1` for a single commit. For example, in a POSIX shell:

```sh
SKIP_SWIFTREMIT_HOOKS=1 git commit -m "docs: update documentation"
```

The hook is optional and does not replace CI. Do not use the opt-out to bypass checks when submitting production code that depends on those checks.

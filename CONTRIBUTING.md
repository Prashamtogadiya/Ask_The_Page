# Contributing

Thanks for taking a look. Bug reports and pull requests are welcome.

## Set up

Follow [Without Docker](README.md#without-docker) in the README. [docs/design.md](docs/design.md) explains how the parts
fit together, and [docs/security.md](docs/security.md) what must stay true.

## Before you open a pull request

```bash
# in backend/
uv run ruff check .
uv run ruff format --check .
uv run pytest -q

# in extension/
pnpm lint
pnpm format:check
pnpm compile
pnpm test
pnpm e2e        # needs `pnpm exec playwright install chromium` once
```

GitHub runs the same checks. None of them need API keys.

## A few rules

- **A bug fix comes with a test** that fails without it.
- **Changes to retrieval, prompts or models come with numbers.** Run the matching eval in `backend/evals/` before and
  after, and put both in the pull request.
- **Text from a page is untrusted.** It never decides which tool runs, and it is always marked as data in a prompt.
- **Keys are never stored, logged or traced**, and no real key belongs in a test.
- **A comment says why**, not what the code already says.

## Reporting a security problem

Please don't open a public issue. Use **Security → Report a vulnerability** on the repository's GitHub page.

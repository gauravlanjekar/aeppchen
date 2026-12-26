# Contributing

Small, focused pull requests are welcome. For anything larger, open an issue first.

You need Node.js 22.18 or later. The tests simulate AWS and the login provider, so no accounts are needed.

```bash
npm ci && npm test
```

- **Rules about apps and access** are in `packages/control-plane/src/apps.ts`. A change there needs a test that tries to get
  around it.
- **Code at the edge** (`packages/edge`) runs in CloudFront Functions, which reject some JavaScript that Node.js accepts.
- **Hosted libraries** are added rarely. Read [the rules](packages/libraries/README.md) first.
- **Terraform:** run `terraform fmt` and `terraform validate`.
- Never commit settings, secrets or company data.

Contributions are published under the [MIT licence](LICENSE).

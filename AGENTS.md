# Working in asma-core-helpers

This package provides shared utilities for ASMA applications. Start with
[the package overview](README.md) and the
[shared library guidance](.github/instructions/shared-libs.instructions.md).
Check consumers before changing an exported type or its runtime validation.

The [instruction index](.github/rules/copilot-instructions.mdc) points to
the ASMA workspace policies. Resolve catalog references against the
verified ASMA workspace supplied for the task. The module carries a local
copy of the [rules](.github/rules/) and [skills](.github/skills/) for
standalone checkouts. Update generated files through the catalog generator.

Use the scripts in [package.json](package.json) to build and test changes.

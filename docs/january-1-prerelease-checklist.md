# January 1, 2027 prerelease checklist

This is preparation, not a publication request and not a version assignment. Establish the exact release version and keep GitHub, Visual Studio Marketplace, and Open VSX as separate destinations.

## Compiler compatibility

- Keep the published compatibility baselines already required by CI; do not replace them with a candidate.
- Use [official Scarp v0.0.8-alpha.7](https://github.com/scarp-lang/scarp/releases/tag/v0.0.8-alpha.7) as an additional reproducible desktop check. Verify the archive and compiler version before activating it.
- Keep alpha.8 historical evidence separate from the [published alpha.9 desktop package](https://github.com/scarp-lang/scarp/releases/tag/v0.0.8-alpha.9). Record the extracted archive checksum and a fresh `scarp --version`; never infer the selected extension compiler from the latest release page.
- For the alpha.9 candidate smoke, verify an invalid file containing a non-ASCII string and a project with an imported failing file. Compare the Diagnostic panel's range to the CLI's schema-1 UTF-8 byte span and one-based Unicode-scalar columns. Check that a related declaration is attached to the correct file.
- Run a program that passes Verify but throws at runtime. Its error belongs in diagnostics or stderr, not the program's stdout panel. Rerun after correcting it and check that stale diagnostics clear. Report separately if the Extension Host was not run.
- Test one standalone file and a manifest project with an in-project sibling import. Confirm the selected compiler, project root, Verify/Run separation, and output/diagnostic location. Native CLI support does not imply VS Code or WebAssembly compatibility.

## Extension release gates

1. Verify the extension's exact source, manifest, packaged VSIX, checksum, and reported version. Inspect the VSIX contents before uploading.
2. Install the candidate in an isolated Extension Development Host on Windows and check activation, compiler discovery, status, navigation, and project test commands. Keep the published extension profile untouched.
3. Record the command line, compiler version, exact test outputs, and any skipped cases. A skipped Extension Host check is not a pass.
4. Obtain the release decision and verify each authorized distribution destination after publication. Do not modify the published compatibility claims before those checks succeed.

See [the release workflow](RELEASING.md) for the repository's publication controls.

# Windows release checks

The x64 build uses Windows PowerShell 5.1, the .NET Framework 4 compiler, Windows tar, Inno Setup 6.4.3, Node 24.24.0 and the dependency lockfile. Allow 4 GB of free disk space and network access to GitHub, nodejs.org and npm. The Windows pipeline sources come from [ai-plugins at the tested commit](https://github.com/jedbjorn/ai-plugins/tree/0ca6dd6a9638a651dd613057dc8dea4a265e60bb/plugins/windows). The build checks the SHA-256 of each download. The user can opt out of the separate FFmpeg and Poppler downloads during setup.

## Unsigned build

Use a clean checkout in a disposable Windows profile. The default build installs Inno Setup in the work folder. To use a prepared copy, pass `-Compiler` with the full path of a trusted Inno Setup 6.4.3 directory. Use a fresh `-Work` directory for each build. The default is `dist` in the checkout.

```powershell
./scripts/windows/build.ps1
./scripts/windows/smoke.ps1 ./dist/Storybench-Setup-x64.exe -Production
```

The smoke test requires an empty profile without Storybench and a free port 4716. It installs offline, launches the tray, creates the sample in a temporary library and verifies that a second launch reuses the service. It quits and reinstalls with review tools, checks the executables and original project, uninstalls, then confirms the library survived. With `-Production`, the repair also installs the agent tools, downloads the 1.6 GB Whisper model and repeats the checks offline. Logs stay in the reported test directory.

Run `npm test` and `npm run test:browser` in a development checkout with Node 24+, Edge or Chrome and media tools on PATH. Use a separate profile for live agent tests. [Desktop checks](../.github/workflows/desktop.yml) can also run on disposable Windows and macOS hosts. The workflows use standard public GitHub runners when local isolated testing or signing is unavailable. Never run a public checkout with access to a persistent signing identity.

## Signed release

1. Confirm the tested commit is on main, review the workflow, compare the version in both package files, and check that the tag and release are unused. Run the [installer workflow](../.github/workflows/windows.yml) manually for unsigned verification.
2. Push the matching version tag, for example `v2.0.0`. Only a tag push starts signing. The repository's **signing** environment admits `v*` tags only. It needs `AZURE_CLIENT_ID`, `AZURE_TENANT_ID`, `AZURE_SUBSCRIPTION_ID`, `SIGNING_ENDPOINT`, `SIGNING_ACCOUNT` and `SIGNING_PROFILE` as environment variables and a federated identity matching the repository's immutable environment subject.
3. The build prepares the payload, tests the deck in Edge and saves the Inno compiler and uninstaller stub. Only the two isolated signing jobs can request an identity token. They sign the launcher and uninstaller, then the packed installer, using SHA-256 and an RFC 3161 timestamp. They run no checkout scripts. Bundled third-party files retain their upstream signatures.
4. The verification job checks the installer and installed executables for a valid timestamped **AnJ Arch-Tech LLC** signature and runs the lifecycle test. Download only the **verified-windows** artifact from that run. Compare its SHA-256 with the job log and test the actual download on an available Windows desktop before promotion.
5. From a clean checkout of the exact tag on the release workstation, run `node scripts/sign-update.js /path/to/verified /path/to/update-ed25519.pem`. This archives the tagged source and signs both SHA-256 values with the release key. Keep the private key outside the repo and runners. The matching public key is pinned in `lib/updates.js`. Back up the private key securely. Rotate it by shipping the new public key in a release signed with the old key.
6. Publish the verified EXE and `SHA256SUMS.txt`, plus `Storybench-update.json` and `Storybench-source.tar.gz` as the latest release for stable tags or as a prerelease for alpha tags. Download all four files from the public URL and compare them with the retained export. Preserve the commit, tag, workflow run, test receipts and hashes. Use a new version for any replacement build.

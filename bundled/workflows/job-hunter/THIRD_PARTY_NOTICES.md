# Third-Party Notices & Upstream Sync Tracking

`job-hunter` is a self-contained, zero-dependency workflow. No third-party runtime packages are bundled or required.

## `tools/boss_recon.mjs` (Read-Only Endpoint Paths & Filter Dictionaries)

The read-only endpoint paths (`/wapi/zpgeek/search/joblist.json`, `/wapi/zpgeek/job/detail.json`, `/wapi/zpuser/wap/getUserInfo.json`), risk-code set (`31, 32, 35, 36, 37`), and lookup dictionaries (city, salary, experience, education, scale, industry, stage, job_type) in `tools/boss_recon.mjs` are derived from `boss-agent-cli`:

- **Upstream Repository**: `https://github.com/can4hou6joeng4/boss-agent-cli`
- **PyPI Package**: `https://pypi.org/project/boss-agent-cli/`
- **Baseline Version Tracked**: `v4.2.22` (synced `2026-12-29`)
- **License**: MIT License

### Upstream Sync Mapping (How to Track Future Upstream Changes)

When BOSS Zhipin updates its web endpoints, filter dictionary codes, or anti-bot risk codes, check the following upstream files in `https://github.com/can4hou6joeng4/boss-agent-cli` against `v4.2.22` (`CHANGELOG.md` / `git diff`):

| Upstream File (`boss-agent-cli`) | Corresponding Section in `tools/boss_recon.mjs` | What to Sync (and What NOT to Sync) |
| --- | --- | --- |
| `src/boss_agent_cli/api/boss.yaml` | `DICTIONARIES`, `buildSearchPath()`, `buildDetailPath()`, `checkLoginAndGuardInBrowser()` | Sync read-only `joblist.json` / `detail.json` / `getUserInfo.json` URL paths, query parameter names, and city/salary/experience/education/scale/stage/industry codes. **Never** port write endpoints (`greet`, `apply`, `exchange`, `chat`) or implicit N+1 detail-fanout filters (`welfare`, `active=today/3d`). |
| `src/boss_agent_cli/api/browser_client.py` | `RISK_CODES`, `VERIFY_URL_RE`, `evaluateInPage()`, `isRiskResponse()` | Sync newly discovered platform risk error codes, captcha/verification redirect patterns, or same-origin `fetch` header requirements. Keep pure Node.js built-in CDP `WebSocket` (do not introduce Python/Patchright dependencies). |

### MIT License Notice

```text
MIT License

Copyright (c) boss-agent-cli contributors (can4hou6joeng4/boss-agent-cli)

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

# Armor vs AWS site speed test

Put your site URLs in `.env`, run one command, get a comparison.

## Setup

```bash
cp .env.example .env
```

Edit `.env` with your sites. Two ways, depending on your setup.

**Same hostname on both sides** (Armor is live in public DNS, AWS is only
reachable by IP — the situation the hosts file was working around):

```bash
SITE_1_NAME=Beer America
SITE_1_URL=https://www.example.com/
SITE_1_AWS_IP=203.0.113.10
```

**Genuinely different URLs:**

```bash
SITE_1_NAME=Corporate Site
ARMOR_SITE_1_URL=https://old.example.com/
AWS_SITE_1_URL=https://new.example.com/
```

Add as many sites as you need — just keep counting up (`SITE_7`, `SITE_8`, ...).
Nothing in the code needs to change.

## Run

```bash
node test-sites.js
```

No `npm install` needed. Requires Node 20 or newer.

If `npm run test:sites` fails with *"running scripts is disabled on this
system"*, that is PowerShell blocking npm's wrapper script, not a problem with
the tool. `node test-sites.js` works regardless.

## The hosts file is not used

You do **not** need to edit `C:\Windows\System32\drivers\etc\hosts`, and you do
not need separate runs for Armor and AWS.

Armor's real public address is found with a direct DNS query, which ignores the
hosts file completely. AWS is reached at the IP you configured. Each side still
gets the correct `Host` header and TLS name, so both are tested properly in one
run — the same thing `curl --resolve` does.

Leave your hosts entries however they are. If public DNS ever starts returning
the AWS IP (i.e. after the real cutover), the tool says so instead of quietly
comparing a server against itself.

## Settings

Optional, all have defaults:

| Setting | Default | Meaning |
| --- | --- | --- |
| `ITERATIONS` | `5` | Requests per site |
| `WARMUP` | `1` | Requests done first and thrown away |
| `TIMEOUT` | `30000` | Timeout per request, in milliseconds |
| `KEEP_ALIVE` | `false` | `false` = new connection each request, so DNS/TCP/TLS are measured every time. `true` = reuse one connection, which is closer to a browser already on the site. |

Every request asks for `gzip, deflate, br`, exactly as a browser does, and the
report shows which compression each side actually returned. If one side
compresses and the other does not, the tool calls it out — that difference
alone can multiply transfer time.

Warm-up requests exist because the very first request to a site is always slower
— DNS isn't cached yet, and the server may need to start a worker or compile a
template. Counting those would just tell you which site you happened to hit
first.

## Output

```
SUMMARY

Site                Armor TTFB  AWS TTFB    Difference          Result
------------------------------------------------------------------------------
Corporate Site      39 ms       364 ms      +325 ms (+833%)     AWS slower - check server/app
Member Portal       32 ms       48 ms       +16 ms (+50%)       No major difference
Public API          48 ms       511 ms      +463 ms (+965%)     AWS slower - check server/app
Down Site           36 ms       FAILED      -                   AWS failing: connect ECONNREFUSED
```

Then a per-site breakdown:

```
Corporate Site
  Armor  https://site1.armor.example.com/
         HTTP 200   4/4 ok   456 B
         DNS     0   TCP     1   TLS     0   Server    37   TTFB    39   Total    39  (ms)
  AWS  https://site1.aws.example.com/
         HTTP 200   4/4 ok   39.5 KB
         DNS     0   TCP     1   TLS     0   Server   363   TTFB   364   Total   365  (ms)
```

## What the numbers mean

| Column | What it measures |
| --- | --- |
| **DNS** | Looking up the hostname |
| **TCP** | Opening the connection |
| **TLS** | The HTTPS handshake |
| **Server** | How long the server took to think, *after* connecting |
| **TTFB** | Total time until the first byte arrives (DNS + TCP + TLS + Server) |
| **Total** | Until the whole page has downloaded |

**Server is the useful one.** TTFB mixes network time and server time together,
so a high TTFB on its own doesn't tell you which. Server strips out the
connection part and leaves only the application's own delay:

- **High Server on AWS** → the application is slow. Look at EC2/IIS, ColdFusion,
  RDS, ALB target response time.
- **High DNS / TCP / TLS on AWS** → the network path is slow. Look at DNS,
  routing, region distance, or the TLS setup.

The `Result` column applies exactly that rule and says which one it looks like.

## Notes

- One site failing doesn't stop the rest — failures are shown and the run
  continues.
- `DNS 0` is normal when the name is already cached by Windows.
- Only sends `GET` requests. Nothing is submitted, created, or changed.
- `.env` is git-ignored, so your real URLs are never committed.

## Testing it without touching production

Two local servers with deliberately different speeds, so you can confirm the
tool reports what it should:

```bash
node scripts/selftest-server.ts
```

Then point `.env` at `http://127.0.0.1:8081` (fast) and
`http://127.0.0.1:8082` (slow) and run the test.

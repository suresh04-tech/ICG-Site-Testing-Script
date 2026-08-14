/**
 * Simple Armor vs AWS site speed comparison.
 *
 * Put your sites in .env, then run:  node test-sites.js
 *
 * Armor and AWS usually share the SAME hostname, with only DNS pointing
 * somewhere different. So instead of editing the Windows hosts file between
 * runs, this connects straight to the AWS IP while still sending the correct
 * Host header and TLS name. Same thing curl --resolve does. Both environments
 * get tested in one run and the hosts file is never touched.
 */
import http from 'node:http';
import https from 'node:https';
import { existsSync } from 'node:fs';
import { Resolver } from 'node:dns/promises';

// resolve4() sends a real DNS query and ignores the Windows hosts file, unlike
// the normal lookup the OS does. That is what lets us find the true public
// (Armor) address even while the hosts file is pointing everything at AWS.
const resolver = new Resolver();

async function publicIp(hostname) {
  const start = Date.now();
  try {
    const addresses = await resolver.resolve4(hostname);
    if (!addresses.length) return { error: 'no A record' };
    return { ip: addresses[0], ms: Date.now() - start };
  } catch (error) {
    return { error: error.code || error.message };
  }
}

if (existsSync('.env')) process.loadEnvFile('.env');

// Some Windows editors save .env with a BOM, which glues an invisible
// character onto the very first key name and makes that setting disappear.
for (const key of Object.keys(process.env)) {
  if (key.charCodeAt(0) === 0xfeff) process.env[key.slice(1)] = process.env[key];
}

const ITERATIONS = Number(process.env.ITERATIONS || 5);
const WARMUP = Number(process.env.WARMUP || 1);
const TIMEOUT = Number(process.env.TIMEOUT || 30000);
const KEEP_ALIVE = /^(1|true|yes)$/i.test(process.env.KEEP_ALIVE || '');

// One reusable connection per protocol, only used when KEEP_ALIVE is on.
const agents = {};
function keepAliveAgent(protocol) {
  const key = protocol === 'https:' ? 'https' : 'http';
  if (!agents[key]) {
    const Agent = key === 'https' ? https.Agent : http.Agent;
    agents[key] = new Agent({ keepAlive: true, maxSockets: 1 });
  }
  return agents[key];
}

// ---------------------------------------------------------------- read sites
// Two ways to describe a site:
//
//   Same hostname, AWS reached by IP (what the hosts file was doing):
//     SITE_1_URL=https://www.example.com/
//     SITE_1_AWS_IP=203.0.113.10
//
//   Genuinely different URLs:
//     ARMOR_SITE_1_URL=https://old.example.com/
//     AWS_SITE_1_URL=https://new.example.com/
//
// Either way, add site 7, 8, 9 by counting up. No code changes.
function readSites() {
  const numbers = new Set();
  for (const key of Object.keys(process.env)) {
    const match = /^(?:SITE_(\d+)_URL|ARMOR_SITE_(\d+)_URL|AWS_SITE_(\d+)_URL|SITE_(\d+)_AWS_IP)$/.exec(key);
    if (match) numbers.add(Number(match[1] || match[2] || match[3] || match[4]));
  }

  const sites = [];
  const problems = [];

  for (const n of [...numbers].sort((a, b) => a - b)) {
    const shared = process.env[`SITE_${n}_URL`];
    const awsIp = process.env[`SITE_${n}_AWS_IP`];
    const armorUrl = process.env[`ARMOR_SITE_${n}_URL`] || shared;
    const awsUrl = process.env[`AWS_SITE_${n}_URL`] || shared;
    const name = process.env[`SITE_${n}_NAME`] || `Site ${n}`;

    if (!armorUrl) {
      problems.push(`Site ${n}: needs SITE_${n}_URL (or ARMOR_SITE_${n}_URL)`);
      continue;
    }
    if (!awsUrl) {
      problems.push(`Site ${n}: needs SITE_${n}_AWS_IP (or AWS_SITE_${n}_URL)`);
      continue;
    }
    if (shared && !awsIp && !process.env[`AWS_SITE_${n}_URL`]) {
      problems.push(`Site ${n}: SITE_${n}_URL is set but SITE_${n}_AWS_IP is missing`);
      continue;
    }
    for (const [label, url] of [[`site ${n} Armor URL`, armorUrl], [`site ${n} AWS URL`, awsUrl]]) {
      if (!/^https?:\/\//.test(url)) problems.push(`${label} must start with http:// or https://`);
    }

    sites.push({ name, armorUrl, awsUrl, awsIp: awsIp || null });
  }

  return { sites, problems, foundAny: numbers.size > 0 };
}

// -------------------------------------------------------- fixed DNS override
// Makes Node connect to a specific IP without changing the hostname, so the
// Host header and the TLS certificate name stay correct.
function fixedLookup(ip) {
  const family = ip.includes(':') ? 6 : 4;
  return (hostname, options, callback) => {
    if (options && options.all) callback(null, [{ address: ip, family }]);
    else callback(null, ip, family);
  };
}

// ------------------------------------------------------------ measure one URL
// Uses the raw http module so we can time each phase separately. A normal
// fetch() call cannot tell you where the time went.
function measure(url, forcedIp) {
  return new Promise((resolve) => {
    const target = new URL(url);
    const client = target.protocol === 'https:' ? https : http;
    const start = Date.now();
    let socketAt, dnsAt, tcpAt, tlsAt, firstByteAt, size = 0, serverIp = null;

    const options = {
      // KEEP_ALIVE=false (default) opens a fresh connection every time, so
      // DNS/TCP/TLS get measured on every request. Set KEEP_ALIVE=true to
      // reuse one connection, which is closer to how a browser behaves once
      // it is already on the site.
      agent: KEEP_ALIVE ? keepAliveAgent(target.protocol) : false,
      timeout: TIMEOUT,
      headers: {
        'user-agent': 'site-speed-test',
        // Browsers always ask for compression. Leaving this out made every
        // response arrive uncompressed, which flattered any server that does
        // not compress and hid the difference entirely.
        'accept-encoding': 'gzip, deflate, br',
      },
    };
    if (forcedIp) options.lookup = fixedLookup(forcedIp);

    const request = client.request(url, options, (response) => {
      firstByteAt = Date.now();
      response.on('data', (chunk) => { size += chunk.length; });
      response.on('end', () => {
        const end = Date.now();
        const connectDone = tlsAt || tcpAt || socketAt || start;
        resolve({
          ok: true,
          status: response.statusCode,
          serverIp,
          encoding: response.headers['content-encoding'] || 'none',
          serverName: response.headers['server'] || '',
          // With a forced IP we skipped the DNS system entirely, so there is
          // no real DNS time to report. Say so rather than printing a fake 0.
          dns: forcedIp ? null : (dnsAt ? dnsAt - socketAt : 0),
          tcp: tcpAt ? tcpAt - (dnsAt || socketAt) : 0,
          tls: tlsAt && tcpAt ? tlsAt - tcpAt : 0,
          ttfb: firstByteAt - start,
          server: firstByteAt - connectDone,   // server think-time on its own
          total: end - start,
          size,
        });
      });
    });

    request.on('socket', (socket) => {
      socketAt = Date.now();
      socket.once('lookup', (_err, address) => { dnsAt = Date.now(); serverIp = address; });
      socket.once('connect', () => {
        tcpAt = Date.now();
        if (!serverIp) serverIp = socket.remoteAddress;
      });
      socket.once('secureConnect', () => { tlsAt = Date.now(); });
    });

    request.on('timeout', () => request.destroy(new Error('timeout')));
    request.on('error', (error) => resolve({ ok: false, error: error.message }));
    request.end();
  });
}

// ------------------------------------------------------------------- averages
function average(list, key) {
  const values = list.map((r) => r[key]).filter((v) => typeof v === 'number');
  if (!values.length) return null;
  return Math.round(values.reduce((a, b) => a + b, 0) / values.length);
}

async function testUrl(url, forcedIp) {
  for (let i = 0; i < WARMUP; i++) await measure(url, forcedIp);   // not counted

  const runs = [];
  for (let i = 0; i < ITERATIONS; i++) runs.push(await measure(url, forcedIp));

  const good = runs.filter((r) => r.ok);
  if (!good.length) {
    return { failed: true, reason: runs[0].error || 'no response', ok: 0, totalRuns: runs.length };
  }

  return {
    failed: false,
    ok: good.length,
    totalRuns: runs.length,
    status: good[0].status,
    serverIp: good[0].serverIp,
    encoding: good[0].encoding,
    serverName: good[0].serverName,
    dns: average(good, 'dns'),
    tcp: average(good, 'tcp'),
    tls: average(good, 'tls'),
    ttfb: average(good, 'ttfb'),
    server: average(good, 'server'),
    total: average(good, 'total'),
    size: average(good, 'size'),
  };
}

// -------------------------------------------------------------------- verdict
function verdict(armor, aws) {
  if (armor.failed && aws.failed) return 'Both sites failing';
  if (aws.failed) return `AWS failing: ${aws.reason}`;
  if (armor.failed) return `Armor failing: ${armor.reason}`;

  // An error page can be fast. Say so, otherwise the timings look fine and
  // you end up comparing how quickly two broken pages fail.
  if (armor.status >= 400 && aws.status >= 400) return `Both returning HTTP ${aws.status} - check the URL`;
  if (aws.status >= 400) return `AWS returning HTTP ${aws.status}`;
  if (armor.status >= 400) return `Armor returning HTTP ${armor.status}`;

  // Judge on total time, not TTFB. A page can start arriving quickly and still
  // take seconds to finish downloading, and TTFB alone would hide that.
  const diff = aws.total - armor.total;
  if (Math.abs(diff) < 100) return 'No major difference';
  if (diff < 0) return 'AWS is faster';

  // Which phase actually grew? DNS is left out because it was bypassed.
  const network = (aws.tcp - armor.tcp) + (aws.tls - armor.tls);
  const server = aws.server - armor.server;
  const download = (aws.total - aws.ttfb) - (armor.total - armor.ttfb);

  const biggest = Math.max(network, server, download);
  if (biggest === download) return 'AWS slower - download/transfer';
  if (biggest === server) return 'AWS slower - check server/app';
  return 'AWS slower - check network/TLS';
}

const ms = (v) => (v === null || v === undefined ? '  n/a' : String(v));
const size = (bytes) => (bytes < 1024 ? `${bytes} B` : `${(bytes / 1024).toFixed(1)} KB`);
const pad = (text, width) => String(text).padEnd(width);
const padLeft = (text, width) => String(text).padStart(width);

// ----------------------------------------------------------------------- main
const { sites, problems, foundAny } = readSites();

if (problems.length || !sites.length) {
  console.error('Configuration problem:\n');
  if (!foundAny) console.error('  - No sites found. Add SITE_1_URL and SITE_1_AWS_IP to .env');
  for (const problem of problems) console.error(`  - ${problem}`);
  console.error('\nFor a site where Armor and AWS share a hostname:');
  console.error('    SITE_1_URL=https://www.example.com/');
  console.error('    SITE_1_AWS_IP=203.0.113.10');
  console.error('\nSee .env.example for the format.');
  process.exit(1);
}

console.log(`\nTesting ${sites.length} site(s), ${ITERATIONS} requests each (plus ${WARMUP} warm-up)\n`);

const results = [];
for (const site of sites) {
  process.stdout.write(`Testing ${site.name}... `);

  let armor;
  let armorIp = null;

  if (site.awsIp) {
    // Same hostname on both sides. Find Armor's real public address with a
    // direct DNS query so the hosts file cannot send us to AWS by mistake.
    const hostname = new URL(site.armorUrl).hostname;
    const resolved = await publicIp(hostname);
    if (resolved.error) {
      armor = { failed: true, reason: `public DNS lookup failed (${resolved.error})`, ok: 0, totalRuns: 0 };
    } else {
      armorIp = resolved.ip;
      armor = await testUrl(site.armorUrl, armorIp);
      if (!armor.failed) armor.dns = resolved.ms;   // real public DNS time
    }
  } else {
    armor = await testUrl(site.armorUrl, null);     // different URLs, normal DNS
  }

  const aws = await testUrl(site.awsUrl, site.awsIp);
  results.push({ ...site, armorIp, armorResult: armor, awsResult: aws });
  console.log('done');
}

// --------------------------------------------------------------- sanity check
// If public DNS already returns the AWS address, the cutover has happened (or
// the configured IP is wrong) and both columns are measuring the same server.
const sameServer = results.filter((r) => r.awsIp && r.armorIp && r.armorIp === r.awsIp);

// ------------------------------------------------------------- summary table
console.log('\n\nSUMMARY\n');
console.log(
  pad('Site', 20) +
  padLeft('Armor TTFB', 11) + padLeft('AWS TTFB', 10) +
  padLeft('Armor Total', 13) + padLeft('AWS Total', 11) +
  padLeft('Total diff', 18) + '  Result',
);
console.log('-'.repeat(115));

for (const r of results) {
  const a = r.armorResult;
  const w = r.awsResult;
  let diff = '-';
  if (!a.failed && !w.failed) {
    const d = w.total - a.total;
    const percent = a.total > 0 ? Math.round((d / a.total) * 100) : 0;
    diff = `${d >= 0 ? '+' : ''}${d} ms (${percent >= 0 ? '+' : ''}${percent}%)`;
  }
  console.log(
    pad(r.name, 20) +
    padLeft(a.failed ? 'FAILED' : `${a.ttfb} ms`, 11) +
    padLeft(w.failed ? 'FAILED' : `${w.ttfb} ms`, 10) +
    padLeft(a.failed ? '-' : `${a.total} ms`, 13) +
    padLeft(w.failed ? '-' : `${w.total} ms`, 11) +
    padLeft(diff, 18) + '  ' +
    verdict(a, w),
  );
}

// ------------------------------------------------------------- detail per site
console.log('\n\nDETAILS\n');

for (const r of results) {
  console.log(`${r.name}`);
  for (const [label, url, res] of [['Armor', r.armorUrl, r.armorResult], ['AWS  ', r.awsUrl, r.awsResult]]) {
    console.log(`  ${label}  ${url}`);
    if (res.failed) {
      console.log(`         FAILED - ${res.reason}\n`);
      continue;
    }
    console.log(
      `         served by ${res.serverIp || 'unknown'} (${res.serverName || '?'})   HTTP ${res.status}   ` +
      `${res.ok}/${res.totalRuns} ok   ${size(res.size)} over the wire, compression: ${res.encoding}`,
    );
    console.log(
      `         DNS ${padLeft(ms(res.dns), 5)}   TCP ${padLeft(res.tcp, 5)}   TLS ${padLeft(res.tls, 5)}   ` +
      `Server ${padLeft(res.server, 5)}   Download ${padLeft(res.total - res.ttfb, 5)}   ` +
      `TTFB ${padLeft(res.ttfb, 5)}   Total ${padLeft(res.total, 5)}  (ms)`,
    );
  }
  console.log('');
}

// We ask for compression on every request. If one side compresses and the
// other does not, that side ships several times more bytes for the same page,
// on every single request.
const compressionGap = results.filter((r) => {
  const a = r.armorResult;
  const w = r.awsResult;
  return !a.failed && !w.failed && a.encoding !== 'none' && w.encoding === 'none';
});

if (compressionGap.length) {
  console.log('COMPRESSION IS OFF ON AWS\n');
  for (const r of compressionGap) {
    const a = r.armorResult;
    const w = r.awsResult;
    const times = a.size > 0 ? (w.size / a.size).toFixed(1) : '?';
    console.log(
      `  ${r.name}: Armor sends ${size(a.size)} (${a.encoding}), AWS sends ${size(w.size)} (none) ` +
      `- ${times}x more data.`,
    );
  }
  console.log('\n  Both were asked for gzip/brotli. Armor compresses, AWS does not, so every');
  console.log('  request moves several times more bytes. Turn on dynamic compression in IIS');
  console.log('  on the AWS side, or put a CDN in front that does it. This is usually the');
  console.log('  cheapest and largest single improvement available here.\n');
}

// A CDN edge answers in a few ms; a distant origin takes hundreds. If Armor
// connects far faster than AWS, Armor is almost certainly behind a CDN and AWS
// is not - which makes that row a comparison of two different setups, not two
// versions of the same one.
const cdnSuspects = results.filter((r) => {
  const a = r.armorResult;
  const w = r.awsResult;
  if (a.failed || w.failed) return false;
  return a.tcp + a.tls < 100 && w.tcp + w.tls > (a.tcp + a.tls) * 3;
});

if (cdnSuspects.length) {
  console.log('NOTE - not comparing like with like on these sites:\n');
  for (const r of cdnSuspects) {
    const a = r.armorResult;
    const w = r.awsResult;
    console.log(
      `  ${r.name}: Armor connects in ${a.tcp + a.tls} ms (${r.armorIp}), ` +
      `AWS takes ${w.tcp + w.tls} ms (${r.awsIp}).`,
    );
  }
  console.log('\n  That gap is too large for the same kind of server. Armor looks like it is');
  console.log('  behind a CDN edge close to this machine, while AWS is being hit directly.');
  console.log('  If AWS will sit behind the same CDN after cutover, these rows overstate');
  console.log('  the regression. If it will not, this IS the regression your users will feel.\n');
}

if (sameServer.length) {
  console.log('WARNING - Armor and AWS resolved to the same server.\n');
  for (const r of sameServer) {
    console.log(`  ${r.name}: public DNS already returns ${r.awsIp}, the configured AWS IP.`);
  }
  console.log('\n  Either DNS has already been cut over, or SITE_n_AWS_IP is wrong.');
  console.log('  Both columns are measuring the same server, so the comparison means nothing.\n');
}

console.log('Server = time the server took to think, after connecting.');
console.log('High Server on AWS  -> look at EC2/IIS/ColdFusion/RDS.');
console.log('High TCP/TLS on AWS -> look at routing, region distance, or TLS setup.');
console.log('');
console.log('The hosts file is not used and does not need changing. Armor is found');
console.log('by a direct public DNS query; AWS is reached at the IP you configured.');
console.log('AWS shows DNS n/a because its name is not in public DNS yet.\n');

// Installs the official agent from a temporary MeshCentral server, updates it to the new build, and rolls it back.
// Checks that the device keeps its NodeID and that commands and file transfers work at each step.
const fs = require('fs'), path = require('path'), cp = require('child_process'), crypto = require('crypto'), https = require('https');
const [newAgent, certStore] = process.argv.slice(2), root = path.resolve('e2e-run'), port = 4430, host = 'mesh.e2e.test', url = 'wss://' + host + ':' + port;
const data = path.join(root, 'meshcentral-data'), mc = path.join(root, 'node_modules', 'meshcentral'), service = 'E2ETestAgent';
const user = 'ci', pass = crypto.randomBytes(18).toString('hex') + 'aA1!';
const env = Object.assign({}, process.env, { NODE_TLS_REJECT_UNAUTHORIZED: '0', NODE_NO_WARNINGS: '1' });
const sleep = ms => new Promise(r => setTimeout(r, ms));
let server = null, failed = 0;
function check(name, ok, detail) { console.log((ok ? 'PASS ' : 'FAIL ') + name + (detail ? '  [' + detail + ']' : '')); if (!ok) failed++; }
function node(args, timeout) { const r = cp.spawnSync(process.execPath, args, { cwd: root, env, encoding: 'utf8', timeout: timeout || 60000 }); return (r.stdout || '') + (r.stderr || ''); }
function ctrl(...args) { return node([path.join(mc, 'meshctrl.js'), ...args, '--url', url, '--loginuser', user, '--loginpass', pass]); }
async function until(name, seconds, fn) { let last; for (let i = 0; i < seconds / 3; i++) { try { last = await fn(); if (last) return last; } catch (ex) { last = ex; } await sleep(3000); } throw new Error('Timeout: ' + name + ' ' + last); }
function get(p, file) { return new Promise((ok, no) => https.get({ host, port, path: p, rejectUnauthorized: false }, r => { const b = []; r.on('data', d => b.push(d)); r.on('end', () => { const x = Buffer.concat(b); if (r.statusCode !== 200) return no(new Error('HTTP ' + r.statusCode)); if (file) fs.writeFileSync(file, x); ok(x); }); }).on('error', no)); }
async function start() {
    const log = fs.openSync(path.join(root, 'server.log'), 'a');
    server = cp.spawn(process.execPath, [mc], { cwd: root, env, stdio: ['ignore', log, log] });
    await until('server', 300, () => get('/').then(() => true));
}
async function stop() { cp.spawnSync('taskkill', ['/pid', String(server.pid), '/t', '/f']); await sleep(3000); }
function installed() {
    const q = cp.spawnSync('sc.exe', ['qc', service], { encoding: 'utf8' }).stdout || '', m = /BINARY_PATH_NAME\s*:\s*"?([^"\r\n]+?\.exe)/i.exec(q);
    return m ? m[1] : null;
}
function openssl(file) { const m = /OpenSSL (\d+\.\d+\.\d+[a-z]*) +\d+ [A-Z][a-z]{2} \d{4}/.exec(fs.readFileSync(file, 'latin1')); return m ? m[1] : null; }
function devices() { const o = ctrl('listdevices', '--json'); return JSON.parse(o.substring(o.indexOf('['))); }
async function online(version) {
    return until('agent online with OpenSSL ' + version, 420, () => {
        const f = installed(); if (!f || openssl(f) !== version) return null;
        const d = devices().filter(x => x.conn & 1); return d.length ? d : null;
    });
}
async function exercise(label, version, expected) {
    await online(version); await sleep(15000);
    const all = devices(), d = all.filter(x => x.conn & 1);
    check(label + ': OpenSSL in the installed agent', openssl(installed()) === version, openssl(installed()));
    check(label + ': one device, connected', all.length === 1 && d.length === 1, all.length + ' device(s)');
    const id = d[0]._id;
    if (expected) check(label + ': same NodeID', id === expected);
    const token = crypto.randomBytes(8).toString('hex'), out = ctrl('runcommand', '--id', id, '--run', 'echo ' + token + ' & whoami', '--reply');
    check(label + ': runs a command', out.includes(token) && /system/i.test(out), out.trim().split(/\r?\n/).pop());
    const src = path.join(root, 'up-' + token + '.bin'), dir = path.join(root, 'dev-' + token), back = path.join(root, 'down-' + token);
    fs.mkdirSync(dir); fs.mkdirSync(back); fs.writeFileSync(src, crypto.randomBytes(5 * 1024 * 1024));
    const up = ctrl('upload', '--id', id, '--file', src, '--target', dir), there = path.join(dir, path.basename(src));
    check(label + ': uploads 5 MB', fs.existsSync(there) && fs.readFileSync(there).equals(fs.readFileSync(src)), up.trim().split(/\r?\n/).pop());
    const down = ctrl('download', '--id', id, '--file', there, '--target', path.join(back, path.basename(src))), got = path.join(back, path.basename(src));
    check(label + ': downloads 5 MB', fs.existsSync(got) && fs.readFileSync(got).equals(fs.readFileSync(src)), down.trim().split(/\r?\n/).pop());
    return id;
}
// Same transfers over and over on a settled agent, and right after its service starts, to compare failure rates.
async function soak(label) {
    const id = devices()[0]._id, src = path.join(root, 'soak.bin'); fs.writeFileSync(src, crypto.randomBytes(5 * 1024 * 1024));
    const good = fs.readFileSync(src); let bad = 0, n = 0; const t0 = Date.now();
    const one = tag => {
        const dir = path.join(root, 'soak-' + label.replace(/\W/g, '') + '-' + tag), back = path.join(dir, 'back.bin'), there = path.join(dir, 'soak.bin'); fs.mkdirSync(dir);
        const u = ctrl('upload', '--id', id, '--file', src, '--target', dir), uok = fs.existsSync(there) && fs.readFileSync(there).equals(good); if (!uok) fs.copyFileSync(src, there);
        const d = ctrl('download', '--id', id, '--file', there, '--target', back), dok = fs.existsSync(back) && fs.readFileSync(back).equals(good);
        n += 2; if (!uok) { bad++; console.log('  ' + label + ' upload ' + tag + ' failed: ' + u.trim()); } if (!dok) { bad++; console.log('  ' + label + ' download ' + tag + ' failed: ' + d.trim()); }
        fs.rmSync(dir, { recursive: true });
    };
    for (let i = 0; i < 25; i++) one('steady' + i);
    const steady = bad + '/' + n, sec = Math.round((Date.now() - t0) / 1000); bad = n = 0;
    for (let r = 0; r < 8; r++) {
        cp.spawnSync('net', ['stop', service]); await sleep(3000); cp.spawnSync('net', ['start', service]);
        await until('reconnect', 120, () => devices().some(x => x.conn & 1)); await sleep(2000 + r * 3000);
        one('after-start-' + (2 + r * 3) + 's');
    }
    console.log('SOAK ' + label + ': steady ' + steady + ' failed in ' + sec + ' s, right after a start ' + bad + '/' + n + ' failed');
}
(async function () {
    fs.mkdirSync(data, { recursive: true });
    fs.writeFileSync(path.join(root, 'package.json'), '{"private":true}');
    cp.execSync('npm install --no-audit --no-fund meshcentral@1.3.3', { cwd: root, stdio: 'inherit' });
    const domain = { newAccounts: false, agentCustomization: { displayName: 'E2E Test Agent', serviceName: service, fileName: 'e2eagent' } };
    if (certStore === 'none') domain.agentConfig = ['nocertstore=1'];
    fs.writeFileSync(path.join(data, 'config.json'), JSON.stringify({ settings: { cert: host, port, redirPort: 0, mpsPort: 0, selfUpdate: false, WANonly: true }, domains: { '': domain } }, null, 1));
    console.log(node([mc, '--createaccount', user, '--pass', pass, '--email', 'ci@localhost.test'], 300000)); console.log(node([mc, '--adminaccount', user], 120000));
    await start();
    console.log(await until('device group', 60, () => { const o = ctrl('adddevicegroup', '--name', 'e2e'); return /ok/i.test(o) ? o : null; }));
    const groups = ctrl('listdevicegroups', '--json'), mesh = JSON.parse(groups.substring(groups.indexOf('[')))[0]._id.split('/').pop();
    const setup = path.join(root, 'setup.exe'), agentUrl = '/meshagents?id=4&meshid=' + encodeURIComponent(mesh) + '&installflags=0';
    await until('official agent', 240, async () => (await get(agentUrl, setup)).length > 1e6);
    console.log('installer from the server: OpenSSL ' + openssl(setup));
    console.log(cp.spawnSync(setup, ['-fullinstall'], { encoding: 'utf8', timeout: 180000 }).stdout);
    const id = await exercise('official agent', '1.1.1s');
    const db = fs.readFileSync(installed().replace(/\.exe$/i, '.db')), rc2 = db.includes(Buffer.from('2a864886f70d010c0106', 'hex'));
    console.log('agent database: SelfNodeCert ' + db.includes('SelfNodeCert') + ', RC2-40 encrypted certificate ' + rc2);
    if (certStore === 'none') check('official agent: identity stored in the database with RC2-40', rc2 && db.includes('SelfNodeCert'));

    await soak('OpenSSL 1.1.1s');

    await stop(); fs.mkdirSync(path.join(data, 'agents'), { recursive: true }); fs.copyFileSync(newAgent, path.join(data, 'agents', 'MeshService64.exe')); await start();
    const wanted = openssl(newAgent); check('new build', /^3\.5\./.test(wanted), wanted);
    await exercise('updated agent', wanted, id);
    cp.spawnSync('net', ['stop', service]); await sleep(4000); cp.spawnSync('net', ['start', service]);
    await exercise('updated agent after a service restart', wanted, id);
    await soak('OpenSSL 3.5');

    await stop(); fs.rmSync(path.join(data, 'agents'), { recursive: true }); await start();
    await exercise('rolled back agent', '1.1.1s', id);

    console.log(cp.spawnSync(installed(), ['-fulluninstall'], { encoding: 'utf8', timeout: 120000 }).stdout);
    await stop(); fs.mkdirSync(path.join(data, 'agents'), { recursive: true }); fs.copyFileSync(newAgent, path.join(data, 'agents', 'MeshService64.exe')); await start();
    await until('new agent', 120, async () => (await get(agentUrl, setup)).length > 1e6);
    const old = devices().map(x => x._id); for (const x of old) ctrl('removedevice', '--id', x);
    console.log(cp.spawnSync(setup, ['-fullinstall'], { encoding: 'utf8', timeout: 180000 }).stdout);
    await exercise('clean install of the new agent', wanted);
})().catch(ex => { check('run', false, ex.stack); }).finally(async () => {
    try { await stop(); } catch (ex) { }
    if (failed) { try { console.log('--- server.log\n' + fs.readFileSync(path.join(root, 'server.log'), 'utf8').slice(-6000)); const f = installed(); console.log('installed', f); if (f) for (const n of fs.readdirSync(path.dirname(f))) { console.log(n); if (/\.log$/.test(n)) console.log(fs.readFileSync(path.join(path.dirname(f), n), 'utf8').slice(-3000)); } } catch (ex) { console.log(ex.message); } }
    console.log(failed ? failed + ' check(s) failed' : 'All checks passed'); process.exit(failed ? 1 : 0);
});

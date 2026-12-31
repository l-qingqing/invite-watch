
import { WorkerMailer } from 'worker-mailer';

const CHECK_MAX_TRIES = 4;
const CHECK_MAX_WAIT_MS = 20000;
const CHECK_MIN_WAIT_MS = 5000;
const STATUS_KEY = 'status';

// 从配置中读取多个邀请码，以英文逗号分隔
function inviteCodes(env) {
  return String(env.INVITES || '')
    .split(',')
    .map((s) => {
      const m = s.trim().match(/([A-Za-z0-9-]+)\/?$/);
      return m ? m[1] : '';
    })
    .filter(Boolean);
}

function readInvite(data) {
  const features = data && data.guild && data.guild.features;
  if (!Array.isArray(features)) return null;
  return {
    open: !features.includes('INVITES_DISABLED'),
    name: data.guild.name || ''
  };
}

async function waitMsOf(resp) {
  let ms = 2000;
  const header = parseFloat(resp.headers.get('retry-after'));
  if (header > 0) ms = Math.ceil(header * 1000);
  try {
    const body = await resp.json();
    if (body.retry_after > 0) ms = Math.ceil(body.retry_after * 1000);
  } catch {}
  return ms;
}

async function checkDirect(code) {
  let resp;
  for (let tries = 1; ; tries++) {
    resp = await fetch(
      `https://discord.com/api/v9/invites/${code}`,
      { headers: { 'User-Agent': 'invite-watch/1.0' } }
    );
    if (resp.status !== 429 || tries >= CHECK_MAX_TRIES) break;
    const wait = await waitMsOf(resp);
    if (wait > CHECK_MAX_WAIT_MS) break;
    await new Promise((r) =>
      setTimeout(r, Math.max(wait, CHECK_MIN_WAIT_MS) + Math.random() * 500)
    );
  }
  if (!resp.ok) return { ok: false, status: resp.status };
  const info = readInvite(await resp.json());
  return info ? { ok: true, status: 200, ...info } : { ok: false, status: 200 };
}

async function checkRelay(env, code) {
  try {
    const url = new URL(env.RELAY_URL.trim());
    url.searchParams.set('code', code);
    const resp = await fetch(url, {
      headers: { 'x-relay-key': env.RELAY_KEY.trim() },
      signal: AbortSignal.timeout(10000)
    });
    if (!resp.ok) return null;
    const data = await resp.json();
    const info = data.status === 200
      ? readInvite({ guild: { features: data.features, name: data.name } })
      : null;
    return info ? { ok: true, status: 200, via: 'relay', ...info } : null;
  } catch {
    return null;
  }
}

async function sendMail(env, subject, text) {
  const mailer = await WorkerMailer.connect({
    credentials: { username: env.MAIL_USER, password: env.MAIL_PASS },
    authType: 'plain',
    host: env.SMTP_HOST || 'smtp.qq.com',
    port: 465,
    secure: true,
  });
  try {
    await mailer.send({
      from: { email: env.MAIL_USER, name: 'invite-watch' },
      to: { email: env.MAIL_TO || env.MAIL_USER },
      subject,
      text,
    });
  } finally {
    mailer.close().catch(() => {});
  }
}

function countToday(status, result) {
  const day = new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);
  const s = status.today && status.today.date === day
    ? status.today
    : { date: day, checks: 0, limited: 0, noResult: 0, maxNoResultStreak: 0 };

  s.checks++;
  if (result.status === 429) s.limited++;
  status.noResultStreak = result.ok ? 0 : (status.noResultStreak || 0) + 1;
  if (!result.ok) s.noResult++;
  s.maxNoResultStreak = Math.max(s.maxNoResultStreak, status.noResultStreak);
  status.today = s;
}

async function runCheck(env) {
  const codes = inviteCodes(env);
  if (!codes.length) return { ok: false, note: 'INVITES 没填' };

  const data = (await env.STATE.get(STATUS_KEY, 'json')) || {};
  data.invites = data.invites || {};

  const results = {};

  for (const code of codes) {
    const status = data.invites[code] || {};
    let result = await checkDirect(code);

    if (!result.ok && env.RELAY_URL && env.RELAY_KEY) {
      result = (await checkRelay(env, code)) || result;
    }

    status.lastCheck = new Date().toISOString();
    status.lastCheckStatus = result.status;
    countToday(status, result);

    if (result.ok) {
      status.name = result.name;

      if (result.open && status.open !== true) {
        try {
          await sendMail(
            env,
            `「${result.name}」已开放加入！`,
            `检测到「${result.name}」的邀请已开放，尽快加入：https://discord.gg/${code}\n\n（开放窗口可能很短，看到邮件就冲）`
          );
          status.open = true;
          status.openedAt = status.lastCheck;
          status.lastMailError = null;
        } catch (e) {
          status.lastMailError = String((e && e.message) || e).slice(0, 200);
        }
      } else if (!result.open) {
        status.open = false;
      }
    }

    data.invites[code] = status;
    results[code] = result;
  }

  await env.STATE.put(STATUS_KEY, JSON.stringify(data));
  return results;
}

export default {
  async scheduled(event, env, ctx) {
    ctx.waitUntil(
      runCheck(env).then((r) => console.log('check:', JSON.stringify(r)))
    );
  },

  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === '/check') {
      const data = (await env.STATE.get(STATUS_KEY, 'json')) || {};
      return Response.json({
        invites: inviteCodes(env),
        status: data.invites || {}
      });
    }

    if (url.pathname === '/test-mail' && request.method === 'POST') {
      if (await env.STATE.get('test_mail_lock')) {
        return Response.json(
          { ok: false, error: '10 分钟内已经测过了' },
          { status: 429 }
        );
      }
      await env.STATE.put('test_mail_lock', '1', { expirationTtl: 600 });
      try {
        await sendMail(
          env,
          'invite-watch 发信测试',
          '这是一封测试邮件。收到说明邮箱配置正确，开放时会像这样通知你。'
        );
        return Response.json({ ok: true });
      } catch (e) {
        return Response.json({
          ok: false,
          error: String((e && e.message) || e)
        });
      }
    }

    return new Response('invite-watch ok');
  },
};

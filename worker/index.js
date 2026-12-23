// Courts Illustrated Worker: serves the static site, saves form submissions to D1,
// sends notification emails, and runs the private /admin CRM (behind Cloudflare Access).

const ADMIN_EMAIL = 'jt@swcourts.com';
const FROM = 'Courts Illustrated <notifications@courtsillustrated.com>';

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS page_views (key TEXT PRIMARY KEY, views INTEGER NOT NULL DEFAULT 0, updated_at TEXT)`,
  `CREATE TABLE IF NOT EXISTS views_daily (day TEXT NOT NULL, key TEXT NOT NULL, views INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (day, key))`,
  `CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT)`,
  `CREATE TABLE IF NOT EXISTS referrers_daily (day TEXT NOT NULL, host TEXT NOT NULL, views INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (day, host))`,
  `CREATE TABLE IF NOT EXISTS contacts (
    id INTEGER PRIMARY KEY AUTOINCREMENT, created_at TEXT NOT NULL DEFAULT (datetime('now')),
    name TEXT, email TEXT, phone TEXT, zip TEXT, court_type TEXT, timeline TEXT, message TEXT,
    builder TEXT, page TEXT, status TEXT NOT NULL DEFAULT 'new', notes TEXT DEFAULT '')`,
  `CREATE TABLE IF NOT EXISTS builder_submissions (
    id INTEGER PRIMARY KEY AUTOINCREMENT, created_at TEXT NOT NULL DEFAULT (datetime('now')),
    name TEXT, email TEXT, company TEXT, data TEXT, status TEXT NOT NULL DEFAULT 'new', notes TEXT DEFAULT '')`,
  `CREATE TABLE IF NOT EXISTS builder_emails (slug TEXT PRIMARY KEY, email TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS change_requests (
    id INTEGER PRIMARY KEY AUTOINCREMENT, created_at TEXT NOT NULL DEFAULT (datetime('now')),
    name TEXT, email TEXT, profile TEXT, matched TEXT, kind TEXT, details TEXT, link TEXT,
    status TEXT NOT NULL DEFAULT 'new', notes TEXT DEFAULT '')`,
  `CREATE TABLE IF NOT EXISTS content_submissions (
    id INTEGER PRIMARY KEY AUTOINCREMENT, created_at TEXT NOT NULL DEFAULT (datetime('now')),
    name TEXT, email TEXT, profile TEXT, matched TEXT, kind TEXT, title TEXT, body TEXT, youtube TEXT,
    approval TEXT, photos INTEGER DEFAULT 0, status TEXT NOT NULL DEFAULT 'new', notes TEXT DEFAULT '')`,
  `CREATE TABLE IF NOT EXISTS content_photos (
    id INTEGER PRIMARY KEY AUTOINCREMENT, submission_id INTEGER NOT NULL, mime TEXT, data TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS ci_reviews (
    id INTEGER PRIMARY KEY AUTOINCREMENT, created_at TEXT NOT NULL DEFAULT (datetime('now')),
    builder TEXT, name TEXT, email TEXT, location TEXT, project TEXT, quote TEXT,
    status TEXT NOT NULL DEFAULT 'new', notes TEXT DEFAULT '')`,
  `CREATE TABLE IF NOT EXISTS review_asks (
    id INTEGER PRIMARY KEY AUTOINCREMENT, created_at TEXT NOT NULL DEFAULT (datetime('now')),
    builder TEXT, builder_email TEXT, customer_name TEXT, customer_email TEXT,
    send_after TEXT NOT NULL, sent_at TEXT)`,
  `CREATE TABLE IF NOT EXISTS members (
    id INTEGER PRIMARY KEY AUTOINCREMENT, created_at TEXT NOT NULL DEFAULT (datetime('now')),
    email TEXT NOT NULL UNIQUE COLLATE NOCASE, name TEXT, company TEXT, tags TEXT DEFAULT '',
    subscribed INTEGER NOT NULL DEFAULT 1, token TEXT NOT NULL, last_sent TEXT)`,
  `CREATE TABLE IF NOT EXISTS broadcasts (
    id INTEGER PRIMARY KEY AUTOINCREMENT, created_at TEXT NOT NULL DEFAULT (datetime('now')),
    subject TEXT, html TEXT, tag TEXT, sent_at TEXT, sent_count INTEGER DEFAULT 0)`,
  `CREATE TABLE IF NOT EXISTS join_photos (
    id INTEGER PRIMARY KEY AUTOINCREMENT, submission_id INTEGER NOT NULL, role TEXT, mime TEXT, data TEXT NOT NULL)`,
];

let schemaReady = false;
async function ensureSchema(db) {
  if (schemaReady) return;
  await db.batch(SCHEMA.map((s) => db.prepare(s)));
  schemaReady = true;
}

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });

const clean = (v, max = 2000) => String(v ?? '').trim().slice(0, max);
const isEmail = (v) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

async function readBody(request) {
  const type = request.headers.get('content-type') || '';
  if (type.includes('application/json')) return await request.json();
  return Object.fromEntries(await request.formData());
}

// ---------- email (Resend). Skipped quietly until RESEND_API_KEY is set. ----------
async function sendEmail(env, to, subject, text, replyTo) {
  if (!env.RESEND_API_KEY || !to.length) return false;
  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { authorization: `Bearer ${env.RESEND_API_KEY}`, 'content-type': 'application/json' },
    body: JSON.stringify({ from: env.MAIL_FROM || FROM, to, subject, text, reply_to: replyTo || undefined }),
  });
  return res.ok;
}

const lines = (obj) => Object.entries(obj).filter(([, v]) => v).map(([k, v]) => `${k}: ${v}`).join('\n');

// ---------- public form handlers ----------
async function handleContact(request, env) {
  const b = await readBody(request);
  if (b.company_website) return json({ ok: true }); // honeypot
  const c = {
    name: clean(b.name, 120), email: clean(b.email, 200), phone: clean(b.phone, 40), zip: clean(b.zip, 10),
    court_type: clean(b.court_type, 60), timeline: clean(b.timeline, 60), message: clean(b.message, 4000),
    builder: clean(b.builder, 80).replace(/[^a-z0-9-]/g, ''), page: clean(b.page, 300),
  };
  if (!c.name || !isEmail(c.email)) return json({ ok: false, error: 'Please add your name and a valid email.' }, 400);
  await env.DB.prepare(
    'INSERT INTO contacts (name,email,phone,zip,court_type,timeline,message,builder,page) VALUES (?,?,?,?,?,?,?,?,?)'
  ).bind(c.name, c.email, c.phone, c.zip, c.court_type, c.timeline, c.message, c.builder, c.page).run();

  const body = lines({ Name: c.name, Email: c.email, Phone: c.phone, ZIP: c.zip, 'Court type': c.court_type,
    Timeline: c.timeline, Builder: c.builder, Page: c.page }) + (c.message ? `\n\n${c.message}` : '');
  const to = [env.ADMIN_EMAIL || ADMIN_EMAIL];
  if (c.builder) {
    const row = await env.DB.prepare('SELECT email FROM builder_emails WHERE slug = ?').bind(c.builder).first();
    if (row?.email) to.push(row.email);
  }
  await sendEmail(env, to, `New court inquiry from ${c.name}${c.zip ? ` (${c.zip})` : ''}`,
    `Someone asked to talk to a builder on Courts Illustrated.\n\n${body}\n\nReply to this email to reach them.`, c.email);
  return json({ ok: true });
}

const JOIN_FIELDS = ['name', 'title', 'company', 'company_url', 'email', 'phone', 'gallery', 'bio', 'courts', 'years',
  'certs', 'court_types', 'service_area', 'website', 'instagram', 'facebook', 'youtube', 'tiktok', 'linkedin', 'x',
  'videos', 'articles', 'reviews', 'license', 'notes', 'review_google', 'review_facebook', 'review_houzz', 'review_bbb', 'review_angi', 'review_nextdoor', 'review_yelp', 'special_experience', 'special_details'];

async function handleJoin(request, env) {
  const b = await readBody(request);
  if (b.company_website) return json({ ok: true }); // honeypot
  const d = {};
  for (const k of JOIN_FIELDS) d[k] = clean(b[k], k === 'bio' || k === 'reviews' || k === 'special_details' ? 6000 : 1000);
  if (!d.name || !d.company || !isEmail(d.email)) return json({ ok: false, error: 'Name, company and a valid email are required.' }, 400);
  if (!b.consent) return json({ ok: false, error: 'Please confirm the consent box.' }, 400);
  const headshot = validPhotos(b.headshot, 1), projects = validPhotos(b.project_photos, 6);
  d.photos = `${headshot.length ? 'headshot + ' : ''}${projects.length} project`;
  const res = await env.DB.prepare('INSERT INTO builder_submissions (name,email,company,data) VALUES (?,?,?,?)')
    .bind(d.name, d.email, d.company, JSON.stringify(d)).run();
  const sid = res.meta.last_row_id;
  for (const [role, list] of [['headshot', headshot], ['project', projects]]) {
    for (const p of list) {
      const { mime, data } = splitPhoto(p);
      await env.DB.prepare('INSERT INTO join_photos (submission_id,role,mime,data) VALUES (?,?,?,?)').bind(sid, role, mime, data).run();
    }
  }
  await sendEmail(env, [env.ADMIN_EMAIL || ADMIN_EMAIL], `New builder profile: ${d.name}, ${d.company}`,
    `A builder submitted a profile for review.\n\n${lines(d)}\n\nReview it at https://courtsillustrated.com/admin`, d.email);
  return json({ ok: true });
}


// Match a submitter's email to a builder profile (via the admin "Builder emails" list).
async function matchProfile(env, email, profile) {
  const row = await env.DB.prepare('SELECT slug FROM builder_emails WHERE lower(email) = lower(?)').bind(email).first();
  if (!row) return 'unverified';
  return profile && profile !== row.slug ? `mismatch (email belongs to ${row.slug})` : row.slug;
}

async function handleUpdate(request, env) {
  const b = await readBody(request);
  if (b.company_website) return json({ ok: true });
  const r = { name: clean(b.name, 120), email: clean(b.email, 200), profile: clean(b.profile, 80).replace(/[^a-z0-9-]/g, ''),
    kind: clean(b.kind, 60), details: clean(b.details, 6000), link: clean(b.link, 500) };
  if (!isEmail(r.email) || !r.details) return json({ ok: false, error: 'Please add your email and describe the change.' }, 400);
  const matched = await matchProfile(env, r.email, r.profile);
  await env.DB.prepare('INSERT INTO change_requests (name,email,profile,matched,kind,details,link) VALUES (?,?,?,?,?,?,?)')
    .bind(r.name, r.email, r.profile, matched, r.kind, r.details, r.link).run();
  await sendEmail(env, [env.ADMIN_EMAIL || ADMIN_EMAIL], `Change request: ${r.profile || 'site'} (${matched})`,
    `${lines({ Name: r.name, Email: r.email, Profile: r.profile, 'Email match': matched, Type: r.kind, Link: r.link })}\n\n${r.details}`, r.email);
  await sendEmail(env, [r.email], 'We got your change request',
    `Thanks${r.name ? ' ' + r.name.split(' ')[0] : ''}. Your request about ${r.profile ? 'your Courts Illustrated profile' : 'Courts Illustrated'} is logged. We review requests weekly and will email you when it's done or if we have questions.\n\nYour request:\n${r.details}\n\nCourts Illustrated`);
  return json({ ok: true });
}

const MAX_PHOTOS = 4, MAX_PHOTO_CHARS = 1_400_000; // ~1 MB per photo after in-browser resizing
const validPhotos = (list, max) => (Array.isArray(list) ? list : []).slice(0, max)
  .filter((p) => typeof p === 'string' && /^data:image\/(jpeg|png|webp);base64,/.test(p) && p.length <= MAX_PHOTO_CHARS);
const splitPhoto = (p) => ({ mime: p.slice(5, p.indexOf(';')), data: p.slice(p.indexOf(',') + 1) });

async function handleSubmit(request, env) {
  const b = await readBody(request);
  if (b.company_website) return json({ ok: true });
  const c = { name: clean(b.name, 120), email: clean(b.email, 200), profile: clean(b.profile, 80).replace(/[^a-z0-9-]/g, ''),
    kind: clean(b.kind, 60), title: clean(b.title, 200), body: clean(b.body, 20000), youtube: clean(b.youtube, 300),
    approval: b.approval === 'trust' ? 'trust' : 'review' };
  if (!isEmail(c.email)) return json({ ok: false, error: c.email ? `"${c.email}" doesn't look like a full email address. Check it has an @ and ends in something like .com.` : 'Please add your email so we can match this to your profile.' }, 400);
  const voice = typeof b.voice === 'string' && /^data:audio\/[a-z0-9.+-]+(;codecs=[a-z0-9.,]+)?;base64,/i.test(b.voice) && b.voice.length <= 1_900_000 ? b.voice : '';
  if (!c.body && !c.youtube && !voice && !(b.photos || []).length) return json({ ok: false, error: 'Add some text, a voice memo, a YouTube link or a photo.' }, 400);
  const photos = validPhotos(b.photos, MAX_PHOTOS);
  if (voice) photos.push(voice);
  const matched = await matchProfile(env, c.email, c.profile);
  const res = await env.DB.prepare('INSERT INTO content_submissions (name,email,profile,matched,kind,title,body,youtube,approval,photos) VALUES (?,?,?,?,?,?,?,?,?,?)')
    .bind(c.name, c.email, c.profile, matched, c.kind, c.title, c.body, c.youtube, c.approval, photos.length).run();
  const sid = res.meta.last_row_id;
  for (const p of photos) {
    const mime = p.slice(5, p.search(/[;,]/));
    await env.DB.prepare('INSERT INTO content_photos (submission_id,mime,data) VALUES (?,?,?)').bind(sid, mime, p.slice(p.indexOf(',') + 1)).run();
  }
  const mode = c.approval === 'trust' ? 'OK to publish without final approval' : 'Send back for final approval';
  await sendEmail(env, [env.ADMIN_EMAIL || ADMIN_EMAIL], `New content: ${c.title || c.kind} (${c.profile || 'no profile'})`,
    `${lines({ Name: c.name, Email: c.email, Profile: c.profile, 'Email match': matched, Type: c.kind, Title: c.title, YouTube: c.youtube, Photos: photos.length - (voice ? 1 : 0), 'Voice memo': voice ? 'yes (play it in the admin page)' : '', Approval: mode })}\n\n${c.body}`, c.email);
  await sendEmail(env, [c.email], 'We got your post',
    `Thanks${c.name ? ' ' + c.name.split(' ')[0] : ''}. Your ${c.kind || 'post'} is in. We prepare submissions weekly. ${c.approval === 'trust' ? "You told us we can publish it once it's ready; we'll email you the link." : "We'll send you the finished version to approve before it goes live."}\n\nCourts Illustrated`);
  return json({ ok: true });
}

// ---------- member emails (broadcasts) ----------
const BROADCAST_FROM = 'JT Dettman <jt@courtsillustrated.com>';
const BROADCAST_REPLY_TO = 'jt@swcourts.com';
const newToken = () => [...crypto.getRandomValues(new Uint8Array(16))].map((x) => x.toString(16).padStart(2, '0')).join('');

// Personalize and add the unsubscribe footer.
function personalize(html, m) {
  const first = (m.name || '').trim().split(/\s+/)[0] || 'there';
  const unsub = `https://courtsillustrated.com/unsubscribe?t=${m.token}`;
  const foot = `<div style="text-align:center;font-family:Arial,sans-serif;font-size:12px;color:#777;padding:18px 10px 30px;">Courts Illustrated &middot; Austin, TX<br><a href="${unsub}" style="color:#777;">Unsubscribe</a> from Courts Illustrated emails.</div>`;
  const body = html.replace(/\[Name\]|\{\{\s*first_name\s*\}\}/gi, esc(first));
  return /<\/body>/i.test(body) ? body.replace(/<\/body>/i, foot + '</body>') : body + foot;
}
const textOf = (html) => html.replace(/<style[\s\S]*?<\/style>/gi, '').replace(/<br\s*\/?>/gi, '\n').replace(/<\/(p|h1|h2|tr|div)>/gi, '\n')
  .replace(/<a [^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi, '$2 ($1)').replace(/<[^>]+>/g, '').replace(/&rarr;/g, '->').replace(/&middot;/g, '·')
  .replace(/&amp;/g, '&').replace(/&nbsp;/g, ' ').replace(/&#?\w+;/g, '').replace(/\n\s*\n\s*\n+/g, '\n\n').trim();

async function sendBatch(env, members, subject, html) {
  let sent = 0;
  for (let i = 0; i < members.length; i += 100) {
    const chunk = members.slice(i, i + 100);
    const payload = chunk.map((m) => {
      const h = personalize(html, m);
      return { from: BROADCAST_FROM, reply_to: BROADCAST_REPLY_TO, to: [m.email], subject, html: h, text: textOf(h),
        headers: { 'List-Unsubscribe': `<https://courtsillustrated.com/unsubscribe?t=${m.token}&one=1>`, 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' } };
    });
    const res = await fetch('https://api.resend.com/emails/batch', { method: 'POST',
      headers: { authorization: `Bearer ${env.RESEND_API_KEY}`, 'content-type': 'application/json' }, body: JSON.stringify(payload) });
    if (!res.ok) throw new Error('Resend: ' + (await res.text()).slice(0, 300));
    sent += chunk.length;
  }
  return sent;
}

async function handleUnsubscribe(request, env, url) {
  await ensureSchema(env.DB);
  const t = clean(url.searchParams.get('t'), 64).replace(/[^a-f0-9]/g, '');
  const page = (msg) => new Response(`<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1"><title>Courts Illustrated</title><body style="font-family:Arial,sans-serif;background:#f4f4f2;color:#111;text-align:center;padding:80px 20px"><h1 style="font-size:28px">${msg}</h1><p><a href="https://courtsillustrated.com" style="color:#111">courtsillustrated.com</a></p></body>`, { headers: { 'content-type': 'text/html; charset=utf-8' } });
  if (!t) return page('That link is missing something.');
  const m = await env.DB.prepare('SELECT id FROM members WHERE token = ?').bind(t).first();
  if (!m) return page('That link has expired.');
  await env.DB.prepare('UPDATE members SET subscribed = 0 WHERE id = ?').bind(m.id).run();
  if (request.method === 'POST') return new Response('ok');
  return page("You're unsubscribed. You won't get more Courts Illustrated emails.");
}

async function handleMembersApi(request, env, path) {
  if (path === 'members' && request.method === 'GET') {
    const { results } = await env.DB.prepare('SELECT id,created_at,email,name,company,tags,subscribed,last_sent FROM members ORDER BY id DESC').all();
    return json(results);
  }
  if (path === 'members/import' && request.method === 'POST') {
    // One per line: "email" or "Name, email, Company" or "Name <email>"; tag applies to all.
    const b = await request.json();
    const tag = clean(b.tag, 40).toLowerCase().replace(/[^a-z0-9 -]/g, '');
    let added = 0, updated = 0, bad = [];
    for (const raw of String(b.lines || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean).slice(0, 2000)) {
      const em = (raw.match(/[^\s<>,;]+@[^\s<>,;]+\.[^\s<>,;]+/) || [])[0];
      if (!em || !isEmail(em)) { bad.push(raw); continue; }
      const rest = raw.replace(em, '').replace(/[<>]/g, '').split(/[,;\t]/).map((x) => x.trim()).filter(Boolean);
      const name = clean(rest[0] || '', 120), company = clean(rest[1] || '', 120);
      const ex = await env.DB.prepare('SELECT id,tags FROM members WHERE email = ?').bind(em).first();
      if (ex) {
        const tags = [...new Set([...(ex.tags || '').split(',').filter(Boolean), ...(tag ? [tag] : [])])].join(',');
        await env.DB.prepare('UPDATE members SET tags = ?, name = COALESCE(NULLIF(?,\'\'), name), company = COALESCE(NULLIF(?,\'\'), company) WHERE id = ?').bind(tags, name, company, ex.id).run();
        updated++;
      } else {
        await env.DB.prepare('INSERT INTO members (email,name,company,tags,token) VALUES (?,?,?,?,?)').bind(em, name, company, tag, newToken()).run();
        added++;
      }
    }
    return json({ ok: true, added, updated, bad });
  }
  if (path === 'members/update' && request.method === 'POST') {
    const b = await request.json();
    if (!Number.isInteger(b.id)) return json({ error: 'bad id' }, 400);
    if (b.delete) { await env.DB.prepare('DELETE FROM members WHERE id = ?').bind(b.id).run(); return json({ ok: true }); }
    await env.DB.prepare('UPDATE members SET tags = COALESCE(?, tags), subscribed = COALESCE(?, subscribed) WHERE id = ?')
      .bind(b.tags === undefined ? null : clean(b.tags, 200).toLowerCase(), b.subscribed === undefined ? null : (b.subscribed ? 1 : 0), b.id).run();
    return json({ ok: true });
  }
  if (path === 'broadcasts' && request.method === 'GET') {
    const { results } = await env.DB.prepare('SELECT id,created_at,subject,tag,sent_at,sent_count FROM broadcasts ORDER BY id DESC LIMIT 100').all();
    return json(results);
  }
  if (path === 'broadcast' && request.method === 'GET') return json(await env.DB.prepare('SELECT * FROM broadcasts WHERE id = ?').bind(Number(new URL(request.url).searchParams.get('id'))).first());
  if (path === 'broadcasts/save' && request.method === 'POST') {
    const b = await request.json();
    const subject = clean(b.subject, 200), html = String(b.html || '').slice(0, 400000), tag = clean(b.tag, 40).toLowerCase();
    if (Number.isInteger(b.id)) {
      const row = await env.DB.prepare('SELECT sent_at FROM broadcasts WHERE id = ?').bind(b.id).first();
      if (row && row.sent_at) return json({ error: 'Already sent. Duplicate it instead.' }, 409);
      await env.DB.prepare('UPDATE broadcasts SET subject=?, html=?, tag=? WHERE id = ?').bind(subject, html, tag, b.id).run();
      return json({ ok: true, id: b.id });
    }
    const r = await env.DB.prepare('INSERT INTO broadcasts (subject,html,tag) VALUES (?,?,?)').bind(subject, html, tag).run();
    return json({ ok: true, id: r.meta.last_row_id });
  }
  if ((path === 'broadcasts/test' || path === 'broadcasts/send') && request.method === 'POST') {
    const b = await request.json();
    const bc = await env.DB.prepare('SELECT * FROM broadcasts WHERE id = ?').bind(b.id).first();
    if (!bc || !bc.subject || !bc.html) return json({ error: 'Save a subject and body first.' }, 400);
    if (!env.RESEND_API_KEY) return json({ error: 'Email is not set up.' }, 500);
    if (path === 'broadcasts/test') {
      const to = isEmail(b.to) ? b.to : (env.ADMIN_EMAIL || ADMIN_EMAIL);
      await sendBatch(env, [{ email: to, name: 'JT Dettman', token: 'test' }], '[TEST] ' + bc.subject, bc.html);
      return json({ ok: true, sent: 1, to });
    }
    if (bc.sent_at) return json({ error: 'This email was already sent.' }, 409);
    const q = bc.tag ? "SELECT * FROM members WHERE subscribed = 1 AND (',' || tags || ',') LIKE ?" : 'SELECT * FROM members WHERE subscribed = 1';
    const st = env.DB.prepare(q);
    const { results } = await (bc.tag ? st.bind('%,' + bc.tag + ',%') : st).all();
    if (!results.length) return json({ error: 'No subscribed members match that list.' }, 400);
    await env.DB.prepare("UPDATE broadcasts SET sent_at = datetime('now') WHERE id = ?").bind(bc.id).run();
    const n = await sendBatch(env, results, bc.subject, bc.html);
    await env.DB.prepare('UPDATE broadcasts SET sent_count = ? WHERE id = ?').bind(n, bc.id).run();
    await env.DB.batch(results.map((m) => env.DB.prepare("UPDATE members SET last_sent = datetime('now') WHERE id = ?").bind(m.id)));
    return json({ ok: true, sent: n });
  }
  return null;
}

// ---------- reviews ----------
async function handleReview(request, env) {
  const b = await readBody(request);
  if (b.company_website) return json({ ok: true });
  const r = { builder: clean(b.builder, 80).replace(/[^a-z0-9-]/g, ''), author: clean(b.author, 120), email: clean(b.email, 200),
    location: clean(b.location, 120), project: clean(b.project, 160), quote: clean(b.quote, 4000) };
  if (!r.quote || !r.author || !isEmail(r.email)) return json({ ok: false, error: 'Please add your review, your name and your email.' }, 400);
  if (b.consent !== 'yes') return json({ ok: false, error: 'Please tick the box to confirm.' }, 400);
  await env.DB.prepare('INSERT INTO ci_reviews (builder,name,email,location,project,quote) VALUES (?,?,?,?,?,?)')
    .bind(r.builder, r.author, r.email, r.location, r.project, r.quote).run();
  await sendEmail(env, [env.ADMIN_EMAIL || ADMIN_EMAIL], `New review for ${r.builder}`,
    `${lines({ Builder: r.builder, Name: r.author, Email: r.email, City: r.location, Project: r.project })}\n\n${r.quote}\n\nCheck it in Admin > Reviews before adding it to the profile.`, r.email);
  return json({ ok: true });
}

const REMIND_DAYS = 3;
async function handleReviewAsk(request, env) {
  const b = await readBody(request);
  if (b.company_website) return json({ ok: true });
  const a = { builder: clean(b.builder, 80).replace(/[^a-z0-9-]/g, ''), email: clean(b.email, 200),
    name: clean(b.customer_name, 80), to: clean(b.customer_email, 200) };
  if (!a.name || !isEmail(a.to) || !isEmail(a.email)) return json({ ok: false, error: "Please add the customer's name and email, and your email." }, 400);
  if (b.consent !== 'yes') return json({ ok: false, error: 'Please tick the box to confirm the customer agreed.' }, 400);
  if ((await matchProfile(env, a.email, a.builder)) !== a.builder)
    return json({ ok: false, error: "That isn't the email we have on file for this profile. Use Request a change to add it." }, 403);
  const dup = await env.DB.prepare("SELECT id FROM review_asks WHERE lower(customer_email)=lower(?) AND created_at > datetime('now','-90 days')").bind(a.to).first();
  if (dup) return json({ ok: false, error: 'This customer already has a reminder scheduled or sent in the last 90 days.' }, 409);
  const today = await env.DB.prepare("SELECT COUNT(*) n FROM review_asks WHERE builder=? AND created_at > datetime('now','-1 day')").bind(a.builder).first();
  if (today && today.n >= 25) return json({ ok: false, error: 'Daily limit reached. Try again tomorrow.' }, 429);
  await env.DB.prepare(`INSERT INTO review_asks (builder,builder_email,customer_name,customer_email,send_after) VALUES (?,?,?,?,datetime('now','+${REMIND_DAYS} days'))`)
    .bind(a.builder, a.email, a.name, a.to).run();
  return json({ ok: true });
}

// Runs on the cron schedule: sends each due reminder once.
async function sendDueReminders(env) {
  await ensureSchema(env.DB);
  const { results } = await env.DB.prepare("SELECT * FROM review_asks WHERE sent_at IS NULL AND send_after <= datetime('now') LIMIT 50").all();
  for (const r of results) {
    const first = r.builder.split('-')[0].replace(/^./, (ch) => ch.toUpperCase());
    const link = `https://courtsillustrated.com/review/${r.builder}`;
    const ok = await sendEmail(env, [r.customer_email], `A quick favor for ${first}?`,
      `Hi ${r.customer_name},\n\n${first} asked us to follow up once after your court project. If you have two minutes, a short review helps other families and schools find a builder they can trust:\n\n${link}\n\nIf you've already left one, thank you, and please ignore this. We won't email you about it again.\n\nCourts Illustrated`, r.builder_email);
    if (ok) await env.DB.prepare("UPDATE review_asks SET sent_at = datetime('now') WHERE id = ?").bind(r.id).run();
  }
}

// ---------- Cloudflare Access check for /admin ----------
let jwks = null;
const b64u = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(s.length / 4) * 4, '=')), (c) => c.charCodeAt(0));

async function accessEmail(request, env) {
  const token = request.headers.get('cf-access-jwt-assertion');
  if (!token || !env.ACCESS_TEAM || !env.ACCESS_AUD) return null;
  const [h, p, s] = token.split('.');
  if (!s) return null;
  const header = JSON.parse(new TextDecoder().decode(b64u(h)));
  const payload = JSON.parse(new TextDecoder().decode(b64u(p)));
  if (!jwks) jwks = (await (await fetch(`https://${env.ACCESS_TEAM}.cloudflareaccess.com/cdn-cgi/access/certs`)).json()).keys;
  let jwk = jwks.find((k) => k.kid === header.kid);
  if (!jwk) { jwks = null; return null; }
  const key = await crypto.subtle.importKey('jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
  const ok = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, b64u(s), new TextEncoder().encode(`${h}.${p}`));
  const aud = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
  if (!ok || !aud.includes(env.ACCESS_AUD) || payload.exp * 1000 < Date.now()) return null;
  const email = String(payload.email || '').toLowerCase();
  return email === (env.ADMIN_EMAIL || ADMIN_EMAIL).toLowerCase() ? email : null;
}

// ---------- admin API ----------
const TABLES = { contacts: 'contacts', builders: 'builder_submissions', changes: 'change_requests', content: 'content_submissions', reviews: 'ci_reviews' };
const STATUSES = ['new', 'contacted', 'in review', 'needs revision', 'awaiting approval', 'approved', 'verified', 'published', 'closed', 'spam'];

function csv(rows) {
  if (!rows.length) return '';
  const cols = Object.keys(rows[0]);
  const q = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  return [cols.join(','), ...rows.map((r) => cols.map((c) => q(r[c])).join(','))].join('\n');
}

async function dashboardData(env) {
    const q = async (sql, ...b) => (await env.DB.prepare(sql).bind(...b).all()).results;
    const one = async (sql) => (await env.DB.prepare(sql).first()).n;
    const since = (t, d) => one(`SELECT COUNT(*) n FROM ${t} WHERE created_at >= datetime('now', '-${d} days')`);
    const pages = "key NOT LIKE 'http%'";
    const out = {
      views: {
        d7: await one(`SELECT COALESCE(SUM(views),0) n FROM views_daily WHERE ${pages} AND day >= date('now','-6 days')`),
        d30: await one(`SELECT COALESCE(SUM(views),0) n FROM views_daily WHERE ${pages} AND day >= date('now','-29 days')`),
        total: await one(`SELECT COALESCE(SUM(views),0) n FROM page_views WHERE ${pages}`),
        clicks30: await one(`SELECT COALESCE(SUM(views),0) n FROM views_daily WHERE key LIKE 'http%' AND day >= date('now','-29 days')`),
      },
      daily: await q(`SELECT day, SUM(views) views FROM views_daily WHERE ${pages} AND day >= date('now','-29 days') GROUP BY day ORDER BY day`),
      topBuilders: await q(`SELECT key, SUM(views) views FROM views_daily WHERE key LIKE '/builders/%' AND day >= date('now','-29 days') GROUP BY key ORDER BY views DESC LIMIT 10`),
      topArticles: await q(`SELECT key, SUM(views) views FROM views_daily WHERE key LIKE '/articles/%' AND day >= date('now','-29 days') GROUP BY key ORDER BY views DESC LIMIT 10`),
      topCompanies: await q(`SELECT key, SUM(views) views FROM views_daily WHERE key LIKE '/companies/%' AND day >= date('now','-29 days') GROUP BY key ORDER BY views DESC LIMIT 10`),
      topClicks: await q(`SELECT key, SUM(views) views FROM views_daily WHERE key LIKE 'http%' AND day >= date('now','-29 days') GROUP BY key ORDER BY views DESC LIMIT 10`),
      referrers: await q(`SELECT host, SUM(views) views FROM referrers_daily WHERE day >= date('now','-29 days') GROUP BY host ORDER BY views DESC LIMIT 10`),
      leads: { d7: await since('contacts', 7), d30: await since('contacts', 30), total: await one('SELECT COUNT(*) n FROM contacts') },
      leadsByBuilder: await q(`SELECT COALESCE(NULLIF(builder,''),'(none)') builder, COUNT(*) n FROM contacts WHERE created_at >= datetime('now','-30 days') GROUP BY 1 ORDER BY n DESC LIMIT 10`),
      pipeline: {
        joins30: await since('builder_submissions', 30), joinsTotal: await one('SELECT COUNT(*) n FROM builder_submissions'),
        content30: await since('content_submissions', 30), contentTotal: await one('SELECT COUNT(*) n FROM content_submissions'),
        reviews30: await since('ci_reviews', 30), reviewsTotal: await one('SELECT COUNT(*) n FROM ci_reviews'),
        asks30: await since('review_asks', 30),
        members: await one('SELECT COUNT(*) n FROM members WHERE subscribed = 1'), members30: await since('members', 30),
        broadcasts: await one('SELECT COUNT(*) n FROM broadcasts WHERE sent_at IS NOT NULL'),
      },
    };
    return out;
}

async function sendWeeklySummary(env) {
  if (!env.RESEND_API_KEY) return;
  const d = await dashboardData(env);
  const wk = async (sql) => (await env.DB.prepare(sql).first()).n;
  const prev = await wk("SELECT COALESCE(SUM(views),0) n FROM views_daily WHERE key NOT LIKE 'http%' AND day BETWEEN date('now','-13 days') AND date('now','-7 days')");
  const n = (x) => Number(x || 0).toLocaleString('en-US');
  const chg = prev ? ` (${d.views.d7 >= prev ? '+' : ''}${Math.round((d.views.d7 - prev) / prev * 100)}% vs prior week)` : '';
  const p = d.pipeline;
  const row = (l, v) => `<tr><td style="padding:6px 12px 6px 0;color:#666">${l}</td><td style="padding:6px 0;font-weight:700">${v}</td></tr>`;
  const top = (t, rows, k, lab) => `<h3 style="margin:22px 0 6px;font-size:15px">${t}</h3>` + (rows.length
    ? '<ol style="margin:0;padding-left:20px">' + rows.slice(0, 5).map((r) => `<li>${lab(r)} <span style="color:#666">· ${n(r[k])}</span></li>`).join('') + '</ol>'
    : '<p style="color:#666;margin:0">No data yet.</p>');
  const lk = (r) => `<a href="${r.key.startsWith('http') ? esc(r.key) : 'https://courtsillustrated.com' + esc(r.key)}">${esc(r.key.replace(/^\/(builders|articles|companies)\//, '').replace(/^https?:\/\/(www\.)?/, ''))}</a>`;
  const html = `<div style="font:15px/1.5 -apple-system,'Segoe UI',Arial,sans-serif;color:#111;max-width:600px">
<div style="background:#111;color:#fff;padding:14px 18px;font-weight:700;letter-spacing:.06em;text-transform:uppercase">Courts Illustrated · Weekly report</div>
<div style="padding:16px 18px;border:1px solid #ddd;border-top:0">
<h2 style="margin:0 0 4px;font-size:20px">${n(d.views.d7)} page views this week${chg}</h2>
<p style="margin:0 0 12px;color:#666">${n(d.leads.d7)} homeowner leads this week · ${n(d.leads.d30)} in the last 30 days</p>
<table style="border-collapse:collapse">${[
    row('Page views · 30 days', n(d.views.d30)),
    row('Lead rate · 30 days', d.views.d30 ? (d.leads.d30 / d.views.d30 * 100).toFixed(1) + '%' : '–'),
    row('Outbound clicks · 30 days', n(d.views.clicks30)),
    row('Builder sign-ups · 30 days', n(p.joins30)),
    row('Content submitted · 30 days', n(p.content30)),
    row('Reviews · 30 days', n(p.reviews30)),
    row('Email subscribers', `${n(p.members)} (+${n(p.members30)} in 30 days)`),
  ].join('')}</table>
${top('Top builder profiles · 30 days', d.topBuilders, 'views', lk)}
${top('Top articles · 30 days', d.topArticles, 'views', lk)}
${top('Where visitors come from · 30 days', d.referrers, 'views', (r) => esc(r.host))}
${top('Leads by builder · 30 days', d.leadsByBuilder, 'n', (r) => esc(r.builder))}
<p style="margin:24px 0 0"><a href="https://courtsillustrated.com/admin" style="background:#0f8a80;color:#fff;padding:10px 16px;text-decoration:none;font-weight:700">Open the full dashboard</a></p>
</div></div>`;
  await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { authorization: `Bearer ${env.RESEND_API_KEY}`, 'content-type': 'application/json' },
    body: JSON.stringify({ from: env.MAIL_FROM || FROM, to: [env.ADMIN_EMAIL || ADMIN_EMAIL], subject: `CI weekly: ${n(d.views.d7)} views, ${n(d.leads.d7)} leads`, html }),
  });
}

async function handleAdminApi(request, env, url) {
  const path = url.pathname.replace('/api/admin/', '');
  if (path === 'counts') {
    const out = {};
    for (const [k, t] of Object.entries(TABLES)) out[k] = (await env.DB.prepare(`SELECT COUNT(*) n FROM ${t} WHERE status = 'new'`).first()).n;
    return json(out);
  }
  if (path === 'dashboard') return json(await dashboardData(env));
  if (path === 'weekly-now' && request.method === 'POST') { await sendWeeklySummary(env); return json({ ok: true }); }
  if (path === 'list' || path === 'export') {
    const table = TABLES[url.searchParams.get('type')];
    if (!table) return json({ error: 'bad type' }, 400);
    const { results } = await env.DB.prepare(`SELECT * FROM ${table} ORDER BY id DESC LIMIT 1000`).all();
    if (path === 'list') return json(results);
    return new Response(csv(results), { headers: { 'content-type': 'text/csv',
      'content-disposition': `attachment; filename="ci-${url.searchParams.get('type')}.csv"` } });
  }
  if (path === 'update' && request.method === 'POST') {
    const b = await request.json();
    const table = TABLES[b.type];
    if (!table || !Number.isInteger(b.id)) return json({ error: 'bad request' }, 400);
    if (b.status !== undefined && !STATUSES.includes(b.status)) return json({ error: 'bad status' }, 400);
    await env.DB.prepare(`UPDATE ${table} SET status = COALESCE(?, status), notes = COALESCE(?, notes) WHERE id = ?`)
      .bind(b.status ?? null, b.notes === undefined ? null : clean(b.notes, 8000), b.id).run();
    return json({ ok: true });
  }
  const PHOTO_TABLE = url.searchParams.get('type') === 'builders' ? 'join_photos' : 'content_photos';
  if (path === 'photos') {
    const sid = Number(url.searchParams.get('submission'));
    const cols = PHOTO_TABLE === 'join_photos' ? 'id, mime, role' : 'id, mime';
    const { results } = await env.DB.prepare(`SELECT ${cols} FROM ${PHOTO_TABLE} WHERE submission_id = ? ORDER BY id`).bind(sid).all();
    return json(results);
  }
  if (path === 'photo') {
    const row = await env.DB.prepare(`SELECT mime, data FROM ${PHOTO_TABLE} WHERE id = ?`).bind(Number(url.searchParams.get('id'))).first();
    if (!row) return new Response('Not found', { status: 404 });
    const bin = Uint8Array.from(atob(row.data), (ch) => ch.charCodeAt(0));
    return new Response(bin, { headers: { 'content-type': row.mime, 'cache-control': 'private, max-age=3600' } });
  }
  if (path === 'delete-photos' && request.method === 'POST') {
    const b = await request.json();
    if (!Number.isInteger(b.id)) return json({ error: 'bad request' }, 400);
    const table = b.type === 'builders' ? 'join_photos' : 'content_photos';
    const r = await env.DB.prepare(`DELETE FROM ${table} WHERE submission_id = ?`).bind(b.id).run();
    return json({ ok: true, deleted: r.meta.changes });
  }
  if (path.startsWith('members') || path.startsWith('broadcast')) {
    const r = await handleMembersApi(request, env, path);
    if (r) return r;
  }
  if (path === 'builder-emails') {
    if (request.method === 'POST') {
      const b = await request.json();
      const slug = clean(b.slug, 80).replace(/[^a-z0-9-]/g, '');
      if (!slug) return json({ error: 'bad slug' }, 400);
      if (b.email) {
        if (!isEmail(b.email)) return json({ error: 'bad email' }, 400);
        await env.DB.prepare('INSERT INTO builder_emails (slug,email) VALUES (?,?) ON CONFLICT(slug) DO UPDATE SET email = excluded.email').bind(slug, clean(b.email, 200)).run();
      } else {
        await env.DB.prepare('DELETE FROM builder_emails WHERE slug = ?').bind(slug).run();
      }
      return json({ ok: true });
    }
    const { results } = await env.DB.prepare('SELECT * FROM builder_emails ORDER BY slug').all();
    return json(results);
  }
  return json({ error: 'not found' }, 404);
}

// ---------- View counts ----------
// Counts human page views of builder, company and article pages (counted by the Worker, no cookies),
// plus clicks from the Best Of page to outside content (videos, builders' own blogs). Key = path or URL.
const BOT = /bot|crawl|spider|slurp|preview|fetch|monitor|lighthouse|headless|curl|wget|python|httpclient|facebookexternalhit|embedly/i;
const COUNTED = /^\/(builders|articles|companies)\/[a-z0-9-]+$/;
async function addView(env, key, referer = '') {
  await ensureSchema(env.DB);
  let host = 'Direct / unknown';
  try { if (referer) { const h = new URL(referer).hostname.replace(/^www\./, ''); host = h === 'courtsillustrated.com' ? '' : h; } } catch {}
  const stmts = [
    env.DB.prepare("INSERT INTO page_views (key, views, updated_at) VALUES (?, 1, datetime('now')) ON CONFLICT(key) DO UPDATE SET views = views + 1, updated_at = datetime('now')").bind(key),
    env.DB.prepare("INSERT INTO views_daily (day, key, views) VALUES (date('now'), ?, 1) ON CONFLICT(day, key) DO UPDATE SET views = views + 1").bind(key),
  ];
  if (host && !key.startsWith('http')) stmts.push(env.DB.prepare("INSERT INTO referrers_daily (day, host, views) VALUES (date('now'), ?, 1) ON CONFLICT(day, host) DO UPDATE SET views = views + 1").bind(host));
  await env.DB.batch(stmts);
}
function isHumanPageView(request) {
  const h = request.headers;
  if (BOT.test(h.get('user-agent') || '')) return false;
  if ((h.get('purpose') || h.get('sec-purpose') || '').includes('prefetch')) return false;
  const dest = h.get('sec-fetch-dest');
  return !dest || dest === 'document';
}
async function handleViews(request, env, url) {
  if (request.method === 'POST') { // click on an outside link from Best Of
    const b = await request.json().catch(() => ({}));
    const key = clean(b.key, 500);
    if (!/^https:\/\//.test(key) || BOT.test(request.headers.get('user-agent') || '')) return json({ ok: false }, 400);
    await addView(env, key);
    return json({ ok: true });
  }
  const keys = (url.searchParams.get('keys') || '').split(',').map((k) => k.trim()).filter(Boolean).slice(0, 300);
  const out = {};
  if (url.searchParams.get('all') === '1') {
    const { results } = await env.DB.prepare('SELECT key, views FROM page_views').all();
    for (const r of results) out[r.key] = r.views;
  } else if (keys.length) {
    const { results } = await env.DB.prepare(`SELECT key, views FROM page_views WHERE key IN (${keys.map(() => '?').join(',')})`).bind(...keys).all();
    for (const r of results) out[r.key] = r.views;
  }
  return new Response(JSON.stringify(out), { headers: { 'content-type': 'application/json', 'cache-control': 'public, max-age=60' } });
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const p = url.pathname;
    if (url.hostname !== 'courtsillustrated.com' && url.hostname !== 'localhost') {
      return Response.redirect('https://courtsillustrated.com' + p + url.search, 301);
    }
    try {
      if (p.startsWith('/api/') || p === '/admin' || p.startsWith('/admin/')) await ensureSchema(env.DB);
      if (p === '/api/contact' && request.method === 'POST') return await handleContact(request, env);
      if (p === '/api/join' && request.method === 'POST') return await handleJoin(request, env);
      if (p === '/api/update' && request.method === 'POST') return await handleUpdate(request, env);
      if (p === '/api/submit' && request.method === 'POST') return await handleSubmit(request, env);
      if (p === '/unsubscribe') return await handleUnsubscribe(request, env, url);
      if (p === '/api/review' && request.method === 'POST') return await handleReview(request, env);
      if (p === '/api/review-ask' && request.method === 'POST') return await handleReviewAsk(request, env);
      if (p === '/admin' || p.startsWith('/admin/') || p.startsWith('/api/admin/')) {
        const who = await accessEmail(request, env);
        if (!who) return new Response('Not authorized.', { status: 401 });
        if (p.startsWith('/api/admin/')) return await handleAdminApi(request, env, url);
        return new Response(ADMIN_HTML.replace('{{EMAIL}}', esc(who)), { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' } });
      }
      if (p === '/api/views') return await handleViews(request, env, url);
      if (p.startsWith('/api/')) return json({ error: 'not found' }, 404);
    } catch (e) {
      return json({ ok: false, error: 'Something went wrong. Please try again.' }, 500);
    }
    const res = await env.ASSETS.fetch(request);
    if (request.method === 'GET' && res.status === 200 && COUNTED.test(p) && isHumanPageView(request)) {
      ctx.waitUntil(addView(env, p, request.headers.get('referer') || '').catch(() => {}));
    }
    return res;
  },
  async scheduled(event, env, ctx) {
    ctx.waitUntil(sendDueReminders(env));
    ctx.waitUntil((async () => {
      await ensureSchema(env.DB);
      const last = await env.DB.prepare("SELECT v FROM meta WHERE k = 'weekly_sent'").first();
      if (new Date(event.scheduledTime).getUTCDay() !== 1 && last) return; // Mondays, plus one first run right away
      await sendWeeklySummary(env);
      await env.DB.prepare("INSERT INTO meta (k, v) VALUES ('weekly_sent', datetime('now')) ON CONFLICT(k) DO UPDATE SET v = excluded.v").run();
    })().catch(() => {}));
  },
};

const ADMIN_HTML = `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex">
<title>CI Admin</title>
<style>
:root{--ink:#111;--paper:#FAFAF7;--line:#ddd;--mute:#666;--accent:#0f8a80}
*{box-sizing:border-box}body{margin:0;font:15px/1.5 -apple-system,'Segoe UI',Inter,Arial,sans-serif;background:var(--paper);color:var(--ink)}
header{background:var(--ink);color:#fff;padding:14px 20px;display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap}
header b{font-size:18px;letter-spacing:.06em;text-transform:uppercase}header span{color:#aaa;font-size:13px}
nav{display:flex;gap:6px;padding:14px 20px 0;flex-wrap:wrap}
nav button,.btn{font:inherit;font-size:14px;border:2px solid var(--ink);background:#fff;padding:7px 14px;cursor:pointer}
nav button[aria-pressed=true]{background:var(--ink);color:#fff}
main{padding:16px 20px 40px}.bar{display:flex;gap:10px;align-items:center;margin-bottom:12px;flex-wrap:wrap}
.bar select,.bar input{font:inherit;padding:6px 8px;border:1px solid #bbb}
.card{background:#fff;border:1px solid var(--line);padding:14px 16px;margin-bottom:10px}
.card h3{margin:0 0 2px;font-size:17px}.meta{color:var(--mute);font-size:13px}
.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(240px,1fr));gap:4px 18px;margin:10px 0;font-size:14px}
.grid div{overflow-wrap:anywhere}.grid i{font-style:normal;color:var(--mute);font-size:12px;text-transform:uppercase;letter-spacing:.06em;display:block}
.msg{white-space:pre-wrap;background:#f6f6f2;padding:10px;margin:8px 0;font-size:14px}
.row{display:flex;gap:10px;align-items:flex-start;flex-wrap:wrap}textarea{font:inherit;width:100%;min-height:60px;padding:8px;border:1px solid #bbb}
.pill{display:inline-block;font-size:12px;padding:2px 8px;border-radius:99px;background:#eee;margin-left:6px}
.pill.new{background:var(--accent);color:#fff}.empty{color:var(--mute);padding:30px 0}
table{border-collapse:collapse;width:100%;max-width:640px}td,th{text-align:left;padding:6px;border-bottom:1px solid var(--line)}
.saved{color:var(--accent);font-size:13px}
.kpis{display:grid;grid-template-columns:repeat(auto-fill,minmax(170px,1fr));gap:10px;margin-bottom:14px}
.kpi{background:#fff;border:1px solid var(--line);padding:12px 14px}.kpi b{display:block;font-size:28px;line-height:1.1}.kpi i{font-style:normal;color:var(--mute);font-size:12px;text-transform:uppercase;letter-spacing:.06em}.kpi small{color:var(--mute);font-size:12px;display:block}
.dgrid{display:grid;grid-template-columns:repeat(auto-fill,minmax(320px,1fr));gap:10px}.dgrid h3{margin:0 0 8px;font-size:15px}
.bars{display:flex;align-items:flex-end;gap:3px;height:140px;padding-top:8px}.bars div{flex:1;background:var(--accent);min-height:2px;position:relative}
.hb{display:grid;grid-template-columns:1fr 60px;gap:4px 8px;font-size:14px;align-items:center}.hb span{overflow-wrap:anywhere}.hb em{font-style:normal;text-align:right;font-variant-numeric:tabular-nums}
.hb .tr{grid-column:1/-1;height:4px;background:#eee;margin-bottom:4px}.hb .tr div{height:4px;background:var(--accent)}
nav .cnt{display:inline-block;min-width:20px;padding:0 6px;margin-left:6px;border-radius:99px;background:#d93636;color:#fff;font-size:12px;font-weight:700;line-height:20px;text-align:center}
.thumbs{display:flex;gap:8px;flex-wrap:wrap;margin:8px 0;align-items:center}.thumbs img{width:140px;height:105px;object-fit:cover;border:1px solid var(--line)}
</style></head><body>
<header><b>Courts Illustrated CRM</b><span>Signed in as {{EMAIL}}</span></header>
<nav><button data-t="dash" aria-pressed="true">Dashboard</button><button data-t="contacts" aria-pressed="false">Contacts</button><button data-t="builders" aria-pressed="false">Builder submissions</button><button data-t="changes" aria-pressed="false">Change requests</button><button data-t="content" aria-pressed="false">Content</button><button data-t="reviews" aria-pressed="false">Reviews</button><button data-t="emails" aria-pressed="false">Builder emails</button><button data-t="members" aria-pressed="false">Members</button><button data-t="send" aria-pressed="false">Send email</button></nav>
<main id="main"></main>
<script>
const STATUSES=${JSON.stringify(STATUSES)};
const esc=s=>String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const link=v=>/^https?:\\/\\//.test(v)?'<a href="'+esc(v)+'" target="_blank" rel="noopener">'+esc(v)+'</a>':esc(v);
let tab='dash',rows=[],filter='open';
const main=document.getElementById('main');
document.querySelectorAll('nav button').forEach(b=>b.onclick=()=>{tab=b.dataset.t;document.querySelectorAll('nav button').forEach(x=>x.setAttribute('aria-pressed',x===b));load();});
async function load(){
  counts();
  if(tab==='dash')return loadDash();
  if(tab==='emails')return loadEmails();
  if(tab==='members')return loadMembers();
  if(tab==='send')return loadSend();
  rows=await (await fetch('/api/admin/list?type='+tab)).json();render();
}
function render(){
  const list=rows.filter(r=>filter==='all'||(filter==='open'?!['closed','spam','published'].includes(r.status):r.status===filter));
  main.innerHTML='<div class="bar"><label>Show <select id="f">'+['open','all',...STATUSES].map(s=>'<option'+(s===filter?' selected':'')+'>'+s+'</option>').join('')+'</select></label>'+
    '<span class="meta">'+list.length+' of '+rows.length+'</span><a class="btn" href="/api/admin/export?type='+tab+'">Export CSV</a></div>'+
    (list.length?list.map(card).join(''):'<p class="empty">Nothing here yet.</p>');
  document.getElementById('f').onchange=e=>{filter=e.target.value;render();};
  main.querySelectorAll('[data-id]').forEach(el=>{
    const id=+el.dataset.id;
    el.querySelector('select').onchange=e=>save(id,{status:e.target.value},el);
    el.querySelector('.savenote').onclick=()=>save(id,{notes:el.querySelector('textarea').value},el);
  });
  main.querySelectorAll('.thumbs').forEach(async t=>{
    const ps=await (await fetch('/api/admin/photos?type='+tab+'&submission='+t.dataset.sub)).json();
    if(!ps.length){t.remove();return;}
    t.innerHTML=ps.map(p=>/^audio/.test(p.mime)?'<audio controls preload="none" src="/api/admin/photo?type='+tab+'&id='+p.id+'"></audio>':'<a href="/api/admin/photo?type='+tab+'&id='+p.id+'" target="_blank" title="'+esc(p.role||'')+'"><img src="/api/admin/photo?type='+tab+'&id='+p.id+'" alt=""></a>').join('')+
      '<button class="btn delph">Delete photos/audio</button>';
    t.querySelector('.delph').onclick=async()=>{
      if(!confirm('Delete these '+ps.length+' photo(s) from the database? Do this after they are saved to the site, or for spam. This cannot be undone.'))return;
      const res=await fetch('/api/admin/delete-photos',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({type:tab,id:+t.dataset.sub})});
      if(res.ok)t.innerHTML='<span class="meta">Photos deleted.</span>';
    };
  });
}
function card(r){
  let fields;r._long='';
  if(tab==='builders'){
    const d=JSON.parse(r.data||'{}');fields={};
    for(const[k,v]of Object.entries(d))if(v&&!['name','bio','reviews','videos','articles','notes'].includes(k))fields[k.replace(/_/g,' ')]=v;
    r._long=['bio','videos','articles','reviews','notes'].filter(k=>d[k]).map(k=>'<i class="meta">'+k+'</i><div class="msg">'+esc(d[k])+'</div>').join('');
    r._long+='<div class="thumbs" data-sub="'+r.id+'"></div>';
  }else{
    const LONG=['message','details','body','quote'],SKIP=['id','created_at','name','status','notes','photos','_long','company'];
    fields={};for(const[k,v]of Object.entries(r))if(v&&!LONG.includes(k)&&!SKIP.includes(k))fields[k==='matched'?'Email match':k==='approval'?(v==='trust'?'Approval':'Approval'):k.replace(/_/g,' ')]=k==='approval'?(v==='trust'?'OK to post without final approval':'Send back for final approval'):v;
    r._long=LONG.filter(k=>r[k]&&k!=='message').map(k=>'<div class="msg">'+esc(r[k])+'</div>').join('');
    if(r.photos)r._long+='<div class="thumbs" data-sub="'+r.id+'"></div>';
  }
  return '<div class="card" data-id="'+r.id+'"><h3>'+esc(r.name)+(r.company?' · '+esc(r.company):'')+'<span class="pill '+esc(r.status)+'">'+esc(r.status)+'</span></h3>'+
    '<div class="meta">#'+r.id+' · '+esc(r.created_at)+' UTC</div>'+
    '<div class="grid">'+Object.entries(fields).filter(([,v])=>v).map(([k,v])=>'<div><i>'+esc(k)+'</i>'+(k==='Email'||k==='email'?'<a href="mailto:'+esc(v)+'">'+esc(v)+'</a>':link(v))+'</div>').join('')+'</div>'+
    (r.message?'<div class="msg">'+esc(r.message)+'</div>':'')+(r._long||'')+
    '<div class="row"><label>Status <select>'+STATUSES.map(s=>'<option'+(s===r.status?' selected':'')+'>'+s+'</option>').join('')+'</select></label></div>'+
    '<textarea placeholder="Notes">'+esc(r.notes)+'</textarea><button class="btn savenote">Save notes</button> <span class="saved"></span></div>';
}
async function counts(){
  try{const c=await (await fetch('/api/admin/counts')).json();
    document.querySelectorAll('nav button').forEach(b=>{let s=b.querySelector('.cnt');const n=c[b.dataset.t]||0;
      if(!n){if(s)s.remove();return;}if(!s){s=document.createElement('span');s.className='cnt';b.appendChild(s);}s.textContent=n;});
    const tot=Object.values(c).reduce((a,b)=>a+b,0);document.title=(tot?'('+tot+') ':'')+'CI Admin';
  }catch(e){}
}
async function save(id,patch,el){
  const res=await fetch('/api/admin/update',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({type:tab,id,...patch})});
  el.querySelector('.saved').textContent=res.ok?'Saved':'Save failed';
  const r=rows.find(x=>x.id===id);if(res.ok&&r)Object.assign(r,patch);
  if(patch.status){counts();el.querySelector('.pill').textContent=patch.status;el.querySelector('.pill').className='pill '+patch.status;}
}
async function loadDash(){
  const m=document.getElementById('main');m.innerHTML='<p class="meta">Loading…</p>';
  const d=await (await fetch('/api/admin/dashboard')).json();
  const f=n=>Number(n||0).toLocaleString('en-US');
  const conv=d.views.d30?((d.leads.d30/d.views.d30)*100).toFixed(1)+'%':'–';
  const kpi=(v,l,s)=>'<div class="kpi"><i>'+l+'</i><b>'+v+'</b>'+(s?'<small>'+s+'</small>':'')+'</div>';
  const days=[];for(let i=29;i>=0;i--){const t=new Date(Date.now()-i*864e5).toISOString().slice(0,10);days.push(t);}
  const byDay={};d.daily.forEach(r=>byDay[r.day]=r.views);const mx=Math.max(1,...days.map(x=>byDay[x]||0));
  const bars='<div class="bars">'+days.map(x=>'<div title="'+x+': '+f(byDay[x])+' views" style="height:'+((byDay[x]||0)/mx*100)+'%"></div>').join('')+'</div><div class="meta" style="display:flex;justify-content:space-between"><span>'+days[0]+'</span><span>today</span></div>';
  const list=(t,rows,k,lab)=>{const top=Math.max(1,...rows.map(r=>r[k]));return '<div class="card"><h3>'+t+'</h3>'+(rows.length?'<div class="hb">'+rows.map(r=>{const name=lab(r);return '<span>'+name+'</span><em>'+f(r[k])+'</em><div class="tr"><div style="width:'+(r[k]/top*100)+'%"></div></div>';}).join('')+'</div>':'<p class="empty" style="padding:8px 0">No data yet.</p>')+'</div>';};
  const link=r=>'<a href="'+esc(r.key)+'" target="_blank">'+esc(r.key.replace(/^\\/(builders|articles|companies)\\//,'').replace(/^https?:\\/\\/(www\\.)?/,''))+'</a>';
  const p=d.pipeline;
  m.innerHTML='<div class="kpis">'+
    kpi(f(d.views.d7),'Page views · 7 days')+kpi(f(d.views.d30),'Page views · 30 days','All time: '+f(d.views.total))+
    kpi(f(d.leads.d30),'Homeowner leads · 30 days','7 days: '+f(d.leads.d7)+' · all time: '+f(d.leads.total))+
    kpi(conv,'Lead rate · 30 days','Leads per page view')+
    kpi(f(d.views.clicks30),'Outbound clicks · 30 days','To videos and builder sites')+
    kpi(f(p.joins30),'Builder sign-ups · 30 days','All time: '+f(p.joinsTotal))+
    kpi(f(p.content30),'Content submitted · 30 days','All time: '+f(p.contentTotal))+
    kpi(f(p.reviews30),'Reviews · 30 days','All time: '+f(p.reviewsTotal)+' · review asks: '+f(p.asks30))+
    kpi(f(p.members),'Email subscribers','+'+f(p.members30)+' in 30 days · '+f(p.broadcasts)+' sends')+
    '</div><div class="card"><h3>Daily page views · last 30 days</h3>'+bars+'</div><div class="dgrid">'+
    list('Top builder profiles · 30 days',d.topBuilders,'views',link)+
    list('Top articles · 30 days',d.topArticles,'views',link)+
    list('Where visitors come from · 30 days',d.referrers,'views',r=>esc(r.host))+
    list('Leads by builder · 30 days',d.leadsByBuilder,'n',r=>esc(r.builder))+
    list('Top company pages · 30 days',d.topCompanies,'views',link)+
    list('Top outbound clicks · 30 days',d.topClicks,'views',link)+
    '</div><p class="meta">Counts real visitors to builder, article and company pages (bots filtered). Daily history started Dec 23, 2026. A summary is emailed every Monday morning.</p><p><button class="btn" id="wk">Email me this week&rsquo;s report now</button> <span class="saved" id="wks"></span></p>';
  document.getElementById('wk').onclick=async()=>{const r=await fetch('/api/admin/weekly-now',{method:'POST'});document.getElementById('wks').textContent=r.ok?'Sent.':'Could not send.';};
}
async function loadEmails(){
  const list=await (await fetch('/api/admin/builder-emails')).json();
  main.innerHTML='<p class="meta">When a buyer asks to talk to a specific builder, the inquiry goes to you and to the email listed here for that builder. Use the builder\\'s page address, e.g. <b>jt-dettman</b>.</p>'+
    '<table><tr><th>Builder (slug)</th><th>Email</th><th></th></tr>'+list.map(r=>'<tr><td>'+esc(r.slug)+'</td><td>'+esc(r.email)+'</td><td><button class="btn" data-del="'+esc(r.slug)+'">Remove</button></td></tr>').join('')+
    '<tr><td><input id="ns" placeholder="jt-dettman"></td><td><input id="ne" placeholder="name@company.com"></td><td><button class="btn" id="add">Add</button></td></tr></table>';
  const post=b=>fetch('/api/admin/builder-emails',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(b)}).then(loadEmails);
  document.getElementById('add').onclick=()=>post({slug:document.getElementById('ns').value,email:document.getElementById('ne').value});
  main.querySelectorAll('[data-del]').forEach(b=>b.onclick=()=>post({slug:b.dataset.del}));
}
const J=(u,b)=>fetch(u,b?{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(b)}:undefined).then(r=>r.json());
async function loadMembers(){
  const list=await J('/api/admin/members');
  const subs=list.filter(m=>m.subscribed).length;
  main.innerHTML='<div class="card"><h3>Add people</h3><p class="meta">One per line: <b>email</b>, or <b>Name, email, Company</b>, or <b>Name &lt;email&gt;</b>. Existing people just get the tag added.</p>'+
    '<textarea id="ml" style="min-height:120px" placeholder="Jason Winkler, jason@example.com, Austin Courts &amp; Floors"></textarea>'+
    '<div class="row" style="margin-top:8px"><label>Tag <input id="mt" placeholder="prospects" style="font:inherit;padding:6px"></label><button class="btn" id="mi">Add to list</button><span class="saved" id="mr"></span></div></div>'+
    '<div class="bar"><span class="meta">'+list.length+' people · '+subs+' subscribed</span><input id="mf" placeholder="Filter by name, email or tag"></div>'+
    '<table style="max-width:none"><tr><th>Name</th><th>Email</th><th>Company</th><th>Tags</th><th>Status</th><th>Last sent</th><th></th></tr>'+
    list.map(m=>'<tr data-m="'+m.id+'" data-q="'+esc((m.name+' '+m.email+' '+m.tags+' '+m.company).toLowerCase())+'"><td>'+esc(m.name)+'</td><td>'+esc(m.email)+'</td><td>'+esc(m.company)+'</td>'+
      '<td><input value="'+esc(m.tags)+'" class="mtag" style="font:inherit;padding:4px;width:140px"></td>'+
      '<td>'+(m.subscribed?'Subscribed':'<b>Unsubscribed</b>')+'</td><td class="meta">'+esc(m.last_sent||'')+'</td>'+
      '<td><button class="btn mdel">Remove</button></td></tr>').join('')+'</table>';
  document.getElementById('mi').onclick=async()=>{
    const r=await J('/api/admin/members/import',{lines:document.getElementById('ml').value,tag:document.getElementById('mt').value});
    document.getElementById('mr').textContent=r.ok?(r.added+' added, '+r.updated+' updated'+(r.bad.length?', skipped: '+r.bad.join(' | '):'')):'Failed';
    if(r.ok)setTimeout(loadMembers,1200);
  };
  document.getElementById('mf').oninput=e=>{const q=e.target.value.toLowerCase();main.querySelectorAll('[data-q]').forEach(tr=>tr.style.display=tr.dataset.q.includes(q)?'':'none');};
  main.querySelectorAll('[data-m]').forEach(tr=>{
    const id=+tr.dataset.m;
    tr.querySelector('.mtag').onchange=e=>J('/api/admin/members/update',{id,tags:e.target.value});
    tr.querySelector('.mdel').onclick=async()=>{if(confirm('Remove this person from the list?')){await J('/api/admin/members/update',{id,delete:true});loadMembers();}};
  });
}
let bcId=null;
async function loadSend(){
  const [list,members]=await Promise.all([J('/api/admin/broadcasts'),J('/api/admin/members')]);
  const tags=[...new Set(members.flatMap(m=>(m.tags||'').split(',').filter(Boolean)))].sort();
  main.innerHTML='<div class="card"><h3>'+(bcId?'Edit email #'+bcId:'New email')+'</h3>'+
    '<p class="meta">From <b>JT Dettman &lt;jt@courtsillustrated.com&gt;</b>, replies go to <b>jt@swcourts.com</b>. [Name] becomes each person\\'s first name. An unsubscribe link is added automatically.</p>'+
    '<div class="row" style="margin-bottom:10px"><label>Start from a template<br><select id="bl" style="font:inherit;padding:6px;min-width:260px"><option value="">Blank / keep what\\'s here</option><option value="/email/builder-invite.html">Builder invite</option></select></label></div>'+
    '<div class="row"><label style="flex:1">Subject<br><input id="bs" style="font:inherit;padding:6px;width:100%"></label>'+
    '<label>Send to<br><select id="bt" style="font:inherit;padding:6px"><option value="">Everyone subscribed</option>'+tags.map(t=>'<option>'+esc(t)+'</option>').join('')+'</select></label>'+
    '</div>'+
    '<label>Email HTML<textarea id="bh" style="min-height:220px;font:12px monospace"></textarea></label>'+
    '<div class="row" style="margin-top:8px"><button class="btn" id="bsv">Save draft</button><button class="btn" id="bpv">Preview</button>'+
    '<input id="bto" placeholder="Test to (default: you)" style="font:inherit;padding:6px"><button class="btn" id="btst">Send test</button>'+
    '<button class="btn" id="bgo" style="background:#111;color:#fff">Send to list</button><button class="btn" id="bnew">New</button><span class="saved" id="bmsg"></span></div>'+
    '<iframe id="bpf" style="width:100%;max-width:680px;height:0;border:1px solid var(--line);margin-top:12px;background:#fff"></iframe></div>'+
    '<h3>Past emails</h3><table style="max-width:none"><tr><th>#</th><th>Subject</th><th>List</th><th>Sent</th><th>Count</th><th></th></tr>'+
    list.map(b=>'<tr><td>'+b.id+'</td><td>'+esc(b.subject)+'</td><td>'+esc(b.tag||'everyone')+'</td><td>'+esc(b.sent_at||'draft')+'</td><td>'+(b.sent_count||'')+'</td><td><button class="btn" data-open="'+b.id+'">'+(b.sent_at?'Copy':'Open')+'</button></td></tr>').join('')+'</table>';
  const $=id=>document.getElementById(id),msg=t=>$('bmsg').textContent=t;
  if(bcId){const b=await J('/api/admin/broadcast?id='+bcId);if(b){$('bs').value=b.subject||'';$('bh').value=b.html||'';$('bt').value=b.tag||'';}}
  $('bl').onchange=async e=>{
    if(!e.target.value)return;
    if(($('bh').value||$('bs').value)&&!confirm('Replace the current subject and body with this template?')){e.target.value='';return;}
    const h=await (await fetch(e.target.value,{cache:'no-store'})).text();
    const t=(h.match(/<title>([^<]*)<[/]title>/i)||[])[1]||'';
    $('bh').value=h;$('bs').value=t.replace(/&amp;/g,'&').trim();
    $('bpv').onclick();msg('Template loaded. Save to keep it.');
  };
  const saveIt=async()=>{const r=await J('/api/admin/broadcasts/save',{id:bcId||undefined,subject:$('bs').value,html:$('bh').value,tag:$('bt').value});if(r.ok){bcId=r.id;msg('Saved as #'+r.id);}else msg(r.error||'Save failed');return r.ok;};
  $('bsv').onclick=saveIt;
  $('bpv').onclick=()=>{const f=$('bpf');f.style.height='900px';f.srcdoc=$('bh').value.replace(/\\[Name\\]/g,'JT');};
  $('btst').onclick=async()=>{if(!await saveIt())return;msg('Sending test…');const r=await J('/api/admin/broadcasts/test',{id:bcId,to:$('bto').value});msg(r.ok?'Test sent to '+r.to:(r.error||'Failed'));};
  $('bgo').onclick=async()=>{
    if(!await saveIt())return;
    const t=$('bt').value,n=members.filter(m=>m.subscribed&&(!t||(','+m.tags+',').includes(','+t+','))).length;
    if(!n)return msg('Nobody subscribed on that list.');
    if(!confirm('Send "'+$('bs').value+'" to '+n+' people'+(t?' tagged '+t:'')+'? This cannot be undone.'))return;
    msg('Sending…');const r=await J('/api/admin/broadcasts/send',{id:bcId});msg(r.ok?'Sent to '+r.sent+' people.':(r.error||'Failed'));if(r.ok){bcId=null;setTimeout(loadSend,1500);}
  };
  $('bnew').onclick=()=>{bcId=null;loadSend();};
  main.querySelectorAll('[data-open]').forEach(b=>b.onclick=async()=>{
    const id=+b.dataset.open,row=list.find(x=>x.id===id);
    if(row.sent_at){const full=await J('/api/admin/broadcast?id='+id);bcId=null;await loadSend();$('bs').value=full.subject;$('bh').value=full.html;$('bt').value=full.tag||'';msg('Copied from #'+id+'. Save to make a new draft.');}
    else{bcId=id;loadSend();}
  });
}
load();
</script></body></html>`;

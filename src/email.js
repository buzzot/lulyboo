'use strict';
// Transactional email via Resend's HTTPS API (no SMTP needed on Railway).
// Without RESEND_API_KEY nothing is sent. Emails (which contain codes and links) are written to the
// server log ONLY when EMAIL_DEV_LOG=true is set explicitly, for local testing. Never enable it in production.

const m = (en, zh) => `⟪${en}⟫⟦${zh}⟧`;
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const emailConfigured = () => !!process.env.RESEND_API_KEY;

async function sendEmail(config, { to, subject, text, html, cc, replyTo, attachments }) {
  const key = process.env.RESEND_API_KEY;
  if (!key) {
    if (process.env.EMAIL_DEV_LOG === 'true') {
      console.log(`[email:dev] to=${to} subject="${subject}"\n${text}`);
      return { dev: true };
    }
    const err = new Error(m('Email is not set up on this portal yet, so we cannot send your code. Please contact Lulyboo.', '平台邮件功能尚未开通，无法发送验证码，请联系 Lulyboo。'));
    err.status = 503;
    throw err;
  }
  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ from: process.env.EMAIL_FROM || 'Lulyboo <onboarding@resend.dev>', to: [].concat(to), cc: cc && [].concat(cc).length ? [].concat(cc) : undefined, subject, text, html, reply_to: replyTo || process.env.EMAIL_REPLY_TO || undefined, attachments: attachments && attachments.length ? attachments.map((a) => ({ filename: a.filename, content: Buffer.from(a.content).toString('base64') })) : undefined }),
  });
  if (!res.ok) {
    const t = await res.text().catch(() => '');
    console.error('Email send failed', res.status, t.slice(0, 300));
    const err = new Error(m('We could not send the email. Please try again later.', '邮件发送失败，请稍后再试。'));
    err.status = 502;
    let reason = ''; try { reason = JSON.parse(t).message || ''; } catch { reason = t.slice(0, 200); }
    err.provider = { status: res.status, reason: String(reason || '').trim() };
    throw err;
  }
  const sent = await res.json().catch(() => ({}));
  return { dev: false, id: sent.id || null };
}

const siteUrl = () => (process.env.PUBLIC_URL || (process.env.RAILWAY_PUBLIC_DOMAIN ? `https://${process.env.RAILWAY_PUBLIC_DOMAIN}` : 'https://lulyboo.space')).replace(/\/$/, '');
const FONT = "Arial,'Microsoft YaHei','PingFang SC',sans-serif";

/** Shared layout: brand header, body rows, footer. `preheader` is the hidden inbox preview text. */
const layout = ({ preheader, body, admin = false, english = false, label = '', foot = '' }) => `<!doctype html>
<html lang="en"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Lulyboo</title></head>
<body style="margin:0;padding:0;background-color:#ffffff;font-family:${FONT};color:#292c30;">
<div style="display:none;max-height:0;overflow:hidden;opacity:0;">${esc(preheader)}</div>
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="background-color:#ffffff;"><tr><td align="center" style="padding:40px 20px;">
<table role="presentation" width="560" cellspacing="0" cellpadding="0" border="0" style="width:100%;max-width:560px;">
<tr><td style="padding:0 0 22px;border-bottom:1px solid #e8e9eb;"><table role="presentation" cellspacing="0" cellpadding="0" border="0"><tr>
<td style="padding:0 12px 0 0;vertical-align:middle;"><img src="${siteUrl()}/static/email-logo.png" width="48" height="46" alt="" style="display:block;border:0;width:48px;height:46px;"></td>
<td style="vertical-align:middle;"><span style="color:#de7367;font-size:28px;line-height:32px;font-weight:700;">Lulyboo</span>
<div style="margin-top:3px;font-size:12px;line-height:16px;color:#73777d;">${label ? esc(label) : admin ? 'ADMIN NOTIFICATION' : english ? 'SUPPLIER PORTAL' : 'SUPPLIER PORTAL · 供应商平台'}</div></td></tr></table></td></tr>
${body}
<tr><td style="border-top:1px solid #e8e9eb;padding:22px 0 0;">${foot ? `<p style="margin:0;font-size:11px;line-height:19px;color:#858990;">${esc(foot)}</p>` : admin ? `<p style="margin:0;font-size:11px;line-height:19px;color:#858990;">Sent to Lulyboo owners (REQUEST_CC) by the supplier portal.</p>
<p style="margin:19px 0 0;font-size:11px;line-height:19px;color:#858990;">Lulyboo · Admin</p>` : `<p style="margin:0;font-size:11px;line-height:19px;color:#858990;">If you weren't expecting this email, you can ignore it.</p>
${english ? '' : '<p style="margin:4px 0 0;font-size:11px;line-height:19px;color:#858990;" lang="zh-CN">如果您未预期收到此邮件，请忽略本邮件。</p>'}
<p style="margin:19px 0 0;font-size:11px;line-height:19px;color:#858990;">Lulyboo · Supplier Portal${english ? '' : ' / 供应商平台'}</p>`}</td></tr>
</table></td></tr></table></body></html>`;

function codeEmail({ code, purpose, minutes }) {
  const what = purpose === 'reset' ? 'reset your password' : 'verify your email';
  const whatZh = purpose === 'reset' ? '重置密码' : '验证邮箱';
  return {
    subject: `${code} is your Lulyboo verification code · 验证码`,
    text: `Your Lulyboo code to ${what}: ${code}\nIt expires in ${minutes} minutes.\n\n您的 Lulyboo ${whatZh}验证码：${code}\n验证码 ${minutes} 分钟内有效。`,
    html: layout({
      preheader: `Your code: ${code} · 您的验证码：${code}`,
      body: `<tr><td style="padding:32px 0 0;"><h1 style="margin:0;font-size:27px;line-height:36px;font-weight:600;">Your verification code</h1>
<p style="margin:8px 0 0;font-size:18px;line-height:28px;color:#73777d;" lang="zh-CN">您的验证码</p></td></tr>
<tr><td style="padding:25px 0 0;"><p style="margin:0;font-size:15px;line-height:25px;">Use this code to ${esc(what)}:</p>
<p style="margin:0;font-size:15px;line-height:26px;color:#62676e;" lang="zh-CN">请使用此验证码${whatZh}：</p>
<div style="margin:20px 0 0;padding:18px 0;background:#faf6f5;border:1px solid #f0dcd9;border-radius:6px;text-align:center;font-size:34px;line-height:40px;font-weight:700;letter-spacing:8px;font-family:Menlo,Consolas,monospace;color:#292c30;">${esc(code)}</div>
<p style="margin:13px 0 0;font-size:12px;line-height:20px;color:#73777d;">Expires in ${minutes} minutes · ${minutes} 分钟内有效</p></td></tr>
<tr><td style="padding:29px 0 30px;"></td></tr>`,
    }),
  };
}

function inviteEmail({ link, companyName, days }) {
  const hello = companyName ? `Hello ${esc(companyName)},` : 'Hello,';
  return {
    subject: 'Invitation to the Lulyboo Supplier Portal · Lulyboo 供应商平台邀请',
    text: `Hello${companyName ? ` ${companyName}` : ''},\n\nLulyboo invites you to join our supplier portal to submit your products, quotations, and photos.\nCreate your account (valid ${days} days):\n${link}\n\n您好，Lulyboo 诚邀您加入供应商平台，提交产品资料、报价及照片。\n请点击以下链接完成注册（${days} 天内有效）：\n${link}`,
    html: layout({
      preheader: "You're invited to the Lulyboo Supplier Portal · 您受邀加入 Lulyboo 供应商平台。",
      body: `<tr><td style="padding:32px 0 0;"><h1 style="margin:0;font-size:27px;line-height:36px;font-weight:600;">You're invited.</h1>
<p style="margin:8px 0 0;font-size:18px;line-height:28px;color:#73777d;" lang="zh-CN">诚邀您加入</p></td></tr>
<tr><td style="padding:25px 0 0;"><p style="margin:0 0 12px;font-size:15px;line-height:25px;">${hello}</p>
<p style="margin:0;font-size:15px;line-height:25px;">Lulyboo invites you to join our supplier portal to submit your products, quotations, and photos.</p>
<p style="margin:18px 0 0;font-size:15px;line-height:26px;color:#62676e;" lang="zh-CN">您好，Lulyboo 诚邀您加入供应商平台，提交产品资料、报价及照片。</p></td></tr>
<tr><td style="padding:30px 0 0;"><table role="presentation" cellspacing="0" cellpadding="0" border="0"><tr><td align="center" bgcolor="#de7367" style="border-radius:6px;">
<a href="${esc(link)}" target="_blank" style="display:inline-block;padding:15px 25px;border:1px solid #de7367;border-radius:6px;font-size:15px;line-height:22px;font-weight:600;color:#ffffff;text-decoration:none;">Create your account · 立即注册</a></td></tr></table>
<p style="margin:13px 0 0;font-size:12px;line-height:20px;color:#73777d;">Invitation valid for ${days} days · 邀请链接 ${days} 天内有效</p></td></tr>
<tr><td style="padding:29px 0 30px;"><p style="margin:0;font-size:12px;line-height:21px;color:#73777d;">If the button doesn't work, <a href="${esc(link)}" style="color:#62676e;text-decoration:underline;">open your registration link</a>.</p>
<p style="margin:3px 0 0;font-size:12px;line-height:21px;color:#73777d;" lang="zh-CN">如果按钮无法打开，请<a href="${esc(link)}" style="color:#62676e;text-decoration:underline;">点击此处注册</a>。</p></td></tr>`,
    }),
  };
}


/** What we can ask a factory for. `en`/`zh` are shown in the form and in the email. */
const REQUEST_ITEMS = {
  dieline: { en: 'Packaging dieline file (print-ready template for box / insert / hang tag)', zh: '包装刀版图（盒子 / 内托 / 吊牌的可印刷模板文件）' },
  checklist: { en: 'Completed checklist (product, packaging and compliance details)', zh: '填写完整的清单（产品、包装及合规信息）' },
  samples: { en: 'Samples (please tell us the cost and how you will ship them)', zh: '样品（请告知费用和寄送方式）' },
  certs: { en: 'Test reports / certificates (CPSIA, CPC, ASTM F963, etc.)', zh: '测试报告 / 证书（CPSIA、CPC、ASTM F963 等）' },
  photos: { en: 'Additional photos or product video', zh: '更多产品照片或视频' },
};

function requestEmail({ ref, companyName, items, other, note, products }) {
  const list = items.filter((k) => REQUEST_ITEMS[k]);
  const enLines = [...list.map((k) => REQUEST_ITEMS[k].en), ...(other ? [other] : [])];
  const zhLines = list.map((k) => REQUEST_ITEMS[k].zh);
  const names = products.map((p) => `${p.product_name || 'Product'}${p.supplier_sku ? ` (${p.supplier_sku})` : ''}`);
  const subject = `[Lulyboo ${ref}] Information request · 资料请求 (${products.length} product${products.length === 1 ? '' : 's'})`;
  const text = `Hello${companyName ? ` ${companyName}` : ''},\n\nFor the following product(s):\n${names.map((n) => `- ${n}`).join('\n')}\n\nPlease send us:\n${enLines.map((l) => `- ${l}`).join('\n')}\n${note ? `\nNote: ${note}\n` : ''}\nIMPORTANT: Please REPLY to this email with the requested items attached. Do not change the subject line and do not start a new email, so that we can link your reply to this request (${ref}).\n\n您好，\n\n针对以下产品：\n${names.map((n) => `- ${n}`).join('\n')}\n\n请提供：\n${[...zhLines, ...(other ? [other] : [])].map((l) => `- ${l}`).join('\n')}\n\n重要：请直接“回复”此邮件并附上所需资料。请勿修改邮件主题，也不要新建邮件，以便我们将您的回复与此请求（${ref}）关联。`;
  const ul = (arr) => `<ul style="margin:8px 0 0;padding-left:20px;font-size:15px;line-height:24px;">${arr.map((l) => `<li>${esc(l)}</li>`).join('')}</ul>`;
  return {
    subject, text,
    html: layout({
      preheader: `Information request ${ref} · 资料请求 ${ref}`,
      body: `<tr><td style="padding:32px 0 0;"><h1 style="margin:0;font-size:27px;line-height:36px;font-weight:600;">Information request</h1>
<p style="margin:8px 0 0;font-size:18px;line-height:28px;color:#73777d;" lang="zh-CN">资料请求</p>
<p style="margin:10px 0 0;font-size:12px;line-height:18px;color:#73777d;">Reference ${esc(ref)} · 编号 ${esc(ref)}</p></td></tr>
<tr><td style="padding:25px 0 0;"><p style="margin:0 0 12px;font-size:15px;line-height:25px;">${companyName ? `Hello ${esc(companyName)},` : 'Hello,'}</p>
<p style="margin:0;font-size:15px;line-height:25px;">For the following product(s):</p>${ul(names)}
<p style="margin:18px 0 0;font-size:15px;line-height:25px;"><strong>Please send us:</strong></p>${ul(enLines)}
<p style="margin:18px 0 0;font-size:15px;line-height:26px;color:#62676e;" lang="zh-CN">针对以上产品，请提供：</p>${ul([...zhLines, ...(other ? [other] : [])])}
${note ? `<p style="margin:18px 0 0;font-size:15px;line-height:25px;"><strong>Note · 备注:</strong> ${esc(note)}</p>` : ''}</td></tr>
<tr><td style="padding:24px 0 0;"><div style="padding:16px 18px;background:#fdf3f1;border:1px solid #f3d3ce;border-radius:6px;">
<p style="margin:0;font-size:14px;line-height:23px;"><strong>Please REPLY to this email</strong> with the requested items attached. <strong>Do not change the subject line and do not start a new email</strong>, so we can link your reply to this request.</p>
<p style="margin:8px 0 0;font-size:14px;line-height:23px;color:#62676e;" lang="zh-CN"><strong>请直接“回复”此邮件</strong>并附上所需资料。<strong>请勿修改邮件主题，也不要新建邮件</strong>，以便我们将您的回复与此请求关联。</p></div></td></tr>
<tr><td style="padding:29px 0 30px;"></td></tr>`,
    }),
  };
}

function staffInviteEmail({ link, name, reset }) {
  const subject = reset ? 'Reset your Lulyboo admin password' : 'You have been added to the Lulyboo admin';
  const lead = reset ? 'Use the link below to choose a new password.' : 'You now have an account on the Lulyboo admin. Use the link below to choose your password.';
  return {
    subject,
    text: `Hello ${name || ''},\n\n${lead}\n${link}\n\nThe link works once and expires in 7 days. If you did not expect this email, ignore it.`,
    html: `<div style="font-family:Arial,sans-serif;font-size:15px;line-height:24px;color:#1d1f23;max-width:520px"><p>Hello ${esc(name || '')},</p><p>${lead}</p><p><a href="${esc(link)}" style="display:inline-block;background:#de7367;color:#fff;text-decoration:none;padding:12px 22px;border-radius:6px;font-weight:600">${reset ? 'Choose a new password' : 'Set your password'}</a></p><p style="color:#73777d;font-size:13px">The link works once and expires in 7 days. If you did not expect this email, ignore it.</p></div>`,
  };
}

/**
 * Development project notices to a supplier (invitation, spec update, new message), in the same layout as the other emails.
 * title/lead/button are [en, zh]; `note` is free text from Lulyboo shown in a highlighted box; `points` is a list of [en, zh].
 */
function projectEmail({ ref, project, companyName, title, lead, noteLabel, note, points = [], button, link, replyHint = false }) {
  const p = (x, zh) => `<p style="margin:${zh ? '6px' : '0'} 0 0;font-size:15px;line-height:${zh ? 26 : 25}px;${zh ? 'color:#62676e;' : ''}"${zh ? ' lang="zh-CN"' : ''}>${x}</p>`;
  const paras = (t) => esc(t).split(/\n{2,}/).map((x) => x.replace(/\n/g, '<br>')).join('<br><br>');
  const text = `${companyName ? `Hello ${companyName},\n\n` : ''}${lead[0]} "${project}" (${ref})${note ? `\n\n${noteLabel ? noteLabel[0] + ':\n' : ''}${note}` : ''}${points.length ? `\n\n${points.map((x) => `- ${x[0]}`).join('\n')}` : ''}\n\n${button[0]}: ${link}\n\n${companyName ? '您好，\n\n' : ''}${lead[1]}“${project}”（${ref}）${points.length ? `\n\n${points.map((x) => `- ${x[1]}`).join('\n')}` : ''}\n\n${button[1]}：${link}`;
  const hint = replyHint ? ['You can simply reply to this email: your reply is added to the project thread.', '直接回复此邮件即可，您的回复会自动添加到项目对话中。'] : null;
  return {
    text: hint ? `${text}\n\n${hint[0]}\n${hint[1]}` : text,
    html: layout({
      preheader: `${title[0]}: ${project} · ${title[1]}`,
      body: `<tr><td style="padding:32px 0 0;"><h1 style="margin:0;font-size:27px;line-height:36px;font-weight:600;">${esc(title[0])}</h1>
<p style="margin:8px 0 0;font-size:18px;line-height:28px;color:#73777d;" lang="zh-CN">${esc(title[1])}</p>
<p style="margin:10px 0 0;font-size:12px;line-height:18px;color:#73777d;">Project ${esc(ref)} · 项目编号 ${esc(ref)}</p></td></tr>
<tr><td style="padding:25px 0 0;">${companyName ? `<p style="margin:0 0 12px;font-size:15px;line-height:25px;">Hello ${esc(companyName)}, <span style="color:#62676e;" lang="zh-CN">您好，</span></p>` : ''}
${p(esc(lead[0]))}${p(esc(lead[1]), true)}
<div style="margin:16px 0 0;padding:14px 18px;background:#faf6f5;border:1px solid #f0dcd9;border-radius:6px;font-size:17px;line-height:24px;font-weight:600;">${esc(project)}</div></td></tr>
${note ? `<tr><td style="padding:20px 0 0;"><div style="padding:16px 18px;background:#fdf3f1;border-left:3px solid #de7367;border-radius:4px;">
${noteLabel ? `<p style="margin:0 0 6px;font-size:12px;line-height:18px;color:#73777d;text-transform:uppercase;letter-spacing:.04em;">${esc(noteLabel[0])} · ${esc(noteLabel[1])}</p>` : ''}
<p style="margin:0;font-size:15px;line-height:24px;">${paras(note)}</p></div></td></tr>` : ''}
${points.length ? `<tr><td style="padding:20px 0 0;"><ul style="margin:0;padding-left:20px;font-size:15px;line-height:24px;">${points.map((x) => `<li style="margin:0 0 8px;">${esc(x[0])}<br><span style="color:#62676e;" lang="zh-CN">${esc(x[1])}</span></li>`).join('')}</ul></td></tr>` : ''}
<tr><td style="padding:26px 0 0;"><table role="presentation" cellspacing="0" cellpadding="0" border="0"><tr><td align="center" bgcolor="#de7367" style="border-radius:6px;">
<a href="${esc(link)}" target="_blank" style="display:inline-block;padding:15px 25px;border:1px solid #de7367;border-radius:6px;font-size:15px;line-height:22px;font-weight:600;color:#ffffff;text-decoration:none;">${esc(button[0])} · ${esc(button[1])}</a></td></tr></table></td></tr>
${hint ? `<tr><td style="padding:20px 0 0;"><p style="margin:0;padding:12px 16px;background:#f4f7f6;border-radius:6px;font-size:14px;line-height:22px;color:#3d4247;">↩ ${esc(hint[0])}<br><span style="color:#62676e;" lang="zh-CN">${esc(hint[1])}</span></p></td></tr>` : ''}
<tr><td style="padding:24px 0 30px;"><p style="margin:0;font-size:12px;line-height:21px;color:#73777d;">If the button doesn't work, <a href="${esc(link)}" style="color:#62676e;text-decoration:underline;">open the project in the supplier portal</a>.</p>
<p style="margin:3px 0 0;font-size:12px;line-height:21px;color:#73777d;" lang="zh-CN">如果按钮无法打开，请<a href="${esc(link)}" style="color:#62676e;text-decoration:underline;">点击此处在供应商平台中查看</a>。</p></td></tr>`,
    }),
  };
}

/**
 * Internal notices to Lulyboo owners (milestones, supplier activity). English only.
 * items: [{ tag, tone: 'red'|'amber'|'green'|'grey', title, sub, href }]; detail: { label, text } shown in a box.
 */
const TONES = { red: ['#fdecec', '#c8312f'], amber: ['#fdf4e3', '#a86400'], green: ['#e7f6ec', '#1d7a43'], grey: ['#f1f1f2', '#5f6368'] };
function adminEmail({ title, intro, project, items = [], detail, button, link, preheader }) {
  const pill = (tag, tone) => { const [bg, fg] = TONES[tone] || TONES.grey; return `<span style="display:inline-block;padding:2px 9px;border-radius:999px;background:${bg};color:${fg};font-size:11px;line-height:18px;font-weight:700;letter-spacing:.04em;text-transform:uppercase;">${esc(tag)}</span>`; };
  const rows = items.map((x) => `<tr><td style="padding:14px 16px;border-top:1px solid #f0e6e4;">
<div>${x.tag ? pill(x.tag, x.tone) : ''}</div>
<div style="margin-top:6px;font-size:16px;line-height:22px;font-weight:600;">${x.href ? `<a href="${esc(x.href)}" style="color:#292c30;text-decoration:none;">${esc(x.title)}</a>` : esc(x.title)}</div>
${x.sub ? `<div style="margin-top:2px;font-size:13px;line-height:20px;color:#73777d;">${esc(x.sub)}</div>` : ''}</td></tr>`).join('');
  const text = `${title}\n${intro ? `\n${intro}\n` : ''}${project ? `\n${project}\n` : ''}${items.map((x) => `\n- ${x.tag ? `[${x.tag}] ` : ''}${x.title}${x.sub ? ` — ${x.sub}` : ''}`).join('')}${detail ? `\n\n${detail.label ? detail.label + ':\n' : ''}${detail.text}` : ''}\n\n${button}: ${link}`;
  return {
    text,
    html: layout({
      admin: true,
      preheader: preheader || title,
      body: `<tr><td style="padding:30px 0 0;"><h1 style="margin:0;font-size:25px;line-height:33px;font-weight:600;">${esc(title)}</h1>
${intro ? `<p style="margin:8px 0 0;font-size:15px;line-height:24px;color:#62676e;">${esc(intro)}</p>` : ''}</td></tr>
${project ? `<tr><td style="padding:18px 0 0;"><div style="padding:13px 16px;background:#faf6f5;border:1px solid #f0dcd9;border-radius:6px;font-size:16px;line-height:22px;font-weight:600;">${esc(project)}</div></td></tr>` : ''}
${items.length ? `<tr><td style="padding:18px 0 0;"><table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="border:1px solid #f0e6e4;border-radius:8px;border-collapse:separate;overflow:hidden;">${rows.replace('border-top:1px solid #f0e6e4;', '')}</table></td></tr>` : ''}
${detail ? `<tr><td style="padding:18px 0 0;"><div style="padding:14px 16px;background:#fdf3f1;border-left:3px solid #de7367;border-radius:4px;">
${detail.label ? `<p style="margin:0 0 6px;font-size:12px;line-height:18px;color:#73777d;text-transform:uppercase;letter-spacing:.04em;">${esc(detail.label)}</p>` : ''}
<p style="margin:0;font-size:15px;line-height:24px;">${esc(detail.text).replace(/\n/g, '<br>')}</p></div></td></tr>` : ''}
<tr><td style="padding:24px 0 30px;"><table role="presentation" cellspacing="0" cellpadding="0" border="0"><tr><td align="center" bgcolor="#de7367" style="border-radius:6px;">
<a href="${esc(link)}" target="_blank" style="display:inline-block;padding:13px 22px;border:1px solid #de7367;border-radius:6px;font-size:15px;line-height:22px;font-weight:600;color:#ffffff;text-decoration:none;">${esc(button)}</a></td></tr></table></td></tr>`,
    }),
  };
}

/**
 * Weekly supplier-payments digest: summary tiles, then one table per section (Overdue / Due this week),
 * rows grouped by supplier. sections: [{ title, tone, total, rows: [{ supplier, po, what, when, amount, href }] }].
 */
function paymentsDigest({ title, intro, tiles = [], sections = [], button, link, preheader }) {
  const money = (v) => `$${Number(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  const tile = (t) => { const [bg, fg] = TONES[t.tone] || TONES.grey; return `<td width="${Math.floor(100 / tiles.length)}%" valign="top" style="padding:0 4px;"><div style="padding:12px 14px;border-radius:8px;background:${bg};">
<div style="font-size:12px;line-height:16px;color:${fg};font-weight:700;text-transform:uppercase;letter-spacing:.04em;">${esc(t.label)}</div>
<div style="margin-top:4px;font-size:21px;line-height:27px;font-weight:700;color:#292c30;">${esc(t.value)}</div>
<div style="font-size:12px;line-height:17px;color:#73777d;">${esc(t.sub || '')}</div></div></td>`; };
  const td = 'padding:8px 10px;border-top:1px solid #f0e6e4;font-size:14px;line-height:20px;vertical-align:top;';
  const section = (sec) => {
    const [bg, fg] = TONES[sec.tone] || TONES.grey;
    const bySup = new Map(); for (const r of sec.rows) bySup.set(r.supplier, [...(bySup.get(r.supplier) || []), r]);
    const body = [...bySup].map(([sup, rows]) => `<tr><td colspan="3" style="padding:10px 10px 4px;font-size:13px;line-height:18px;font-weight:700;color:#292c30;background:#fbf8f7;border-top:1px solid #f0e6e4;">${esc(sup)}${rows.length > 1 ? `<span style="font-weight:400;color:#73777d;"> · ${rows.length} payments · ${money(rows.reduce((a, r) => a + r.amount, 0))}</span>` : ''}</td></tr>
${rows.map((r) => `<tr><td width="58%" style="${td}">${r.href ? `<a href="${esc(r.href)}" style="color:#292c30;text-decoration:none;font-weight:600;">PO ${esc(r.po)}</a>` : `<b>PO ${esc(r.po)}</b>`}<div style="font-size:12px;line-height:17px;color:#73777d;">${esc(r.what || '')}</div></td>
<td width="22%" style="${td}white-space:nowrap;"><span style="display:inline-block;padding:1px 8px;border-radius:999px;background:${bg};color:${fg};font-size:12px;line-height:18px;font-weight:700;">${esc(r.when)}</span></td>
<td width="20%" align="right" style="${td}white-space:nowrap;font-weight:700;">${money(r.amount)}</td></tr>`).join('')}`).join('');
    return `<tr><td style="padding:22px 0 0;"><table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0"><tr>
<td style="font-size:16px;line-height:22px;font-weight:700;">${esc(sec.title)} <span style="font-weight:400;color:#73777d;font-size:14px;">· ${sec.rows.length}</span></td><td align="right" style="font-size:16px;line-height:22px;font-weight:700;color:${fg};">${money(sec.total)}</td></tr></table>
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="margin-top:8px;border:1px solid #f0e6e4;border-radius:8px;border-collapse:separate;overflow:hidden;table-layout:fixed;">${body.replace('border-top:1px solid #f0e6e4;', '')}</table></td></tr>`;
  };
  const text = `${title}\n${intro ? `\n${intro}\n` : ''}${tiles.map((t) => `${t.label}: ${t.value}${t.sub ? ` (${t.sub})` : ''}`).join(' · ')}\n${sections.map((sec) => `\n${sec.title.toUpperCase()} — ${money(sec.total)}\n${sec.rows.map((r) => `  ${r.when.padEnd(12)} ${r.supplier} · PO ${r.po} · ${r.what || ''} · ${money(r.amount)}`).join('\n')}`).join('\n')}\n\n${button}: ${link}`;
  return {
    text,
    html: layout({
      admin: true, preheader: preheader || title,
      body: `<tr><td style="padding:30px 0 0;"><h1 style="margin:0;font-size:25px;line-height:33px;font-weight:600;">${esc(title)}</h1>
${intro ? `<p style="margin:8px 0 0;font-size:15px;line-height:24px;color:#62676e;">${esc(intro)}</p>` : ''}</td></tr>
${tiles.length ? `<tr><td style="padding:18px 0 0;"><table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="margin:0 -4px;"><tr>${tiles.map(tile).join('')}</tr></table></td></tr>` : ''}
${sections.filter((x) => x.rows.length).map(section).join('')}
<tr><td style="padding:24px 0 30px;"><table role="presentation" cellspacing="0" cellpadding="0" border="0"><tr><td align="center" bgcolor="#de7367" style="border-radius:6px;">
<a href="${esc(link)}" target="_blank" style="display:inline-block;padding:13px 22px;border:1px solid #de7367;border-radius:6px;font-size:15px;line-height:22px;font-weight:600;color:#ffffff;text-decoration:none;">${esc(button)}</a></td></tr></table></td></tr>`,
    }),
  };
}

/** Plain bilingual notice with a button (holiday schedule reminder etc.). en / zh are the editable message bodies. */
function noticeEmail({ title, companyName, en, zh, button, link }) {
  const paras = (t) => esc(t).split(/\n{2,}/).map((x) => x.replace(/\n/g, '<br>')).join('<br><br>');
  const text = `${companyName ? `Hello ${companyName},\n\n` : ''}${en}\n\n${button[0]}: ${link}\n\n${companyName ? '您好，\n\n' : ''}${zh}\n\n${button[1]}：${link}`;
  return {
    text,
    html: layout({
      preheader: `${title[0]} · ${title[1]}`,
      body: `<tr><td style="padding:32px 0 0;"><h1 style="margin:0;font-size:26px;line-height:34px;font-weight:600;">${esc(title[0])}</h1>
<p style="margin:8px 0 0;font-size:18px;line-height:28px;color:#73777d;" lang="zh-CN">${esc(title[1])}</p></td></tr>
<tr><td style="padding:24px 0 0;">${companyName ? `<p style="margin:0 0 12px;font-size:15px;line-height:25px;">Hello ${esc(companyName)},</p>` : ''}
<p style="margin:0;font-size:15px;line-height:25px;">${paras(en)}</p></td></tr>
<tr><td style="padding:22px 0 0;"><div style="padding:16px 18px;background:#faf6f5;border-radius:6px;">${companyName ? '<p style="margin:0 0 10px;font-size:15px;line-height:25px;color:#3d4247;" lang="zh-CN">您好，</p>' : ''}
<p style="margin:0;font-size:15px;line-height:26px;color:#3d4247;" lang="zh-CN">${paras(zh)}</p></div></td></tr>
<tr><td style="padding:26px 0 0;"><table role="presentation" cellspacing="0" cellpadding="0" border="0"><tr><td align="center" bgcolor="#de7367" style="border-radius:6px;">
<a href="${esc(link)}" target="_blank" style="display:inline-block;padding:15px 25px;border:1px solid #de7367;border-radius:6px;font-size:15px;line-height:22px;font-weight:600;color:#ffffff;text-decoration:none;">${esc(button[0])} · ${esc(button[1])}</a></td></tr></table></td></tr>
<tr><td style="padding:24px 0 30px;"><p style="margin:0;font-size:12px;line-height:21px;color:#73777d;">If the button doesn't work, open this link: <a href="${esc(link)}" style="color:#62676e;">${esc(link)}</a></p></td></tr>`,
    }),
  };
}

/** Shipment confirmation / documents email to a supplier (English, reply by email). */
function shipmentEmail({ name, intro, rows = [], shipment, listLabel = 'Please send', asks = [], received = [], closing }) {
  const td = 'padding:7px 9px;border:1px solid #ece6e4;font-size:13px;line-height:19px;';
  const table = rows.length ? `<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="border-collapse:collapse;margin-top:6px;">
<tr>${['PO', 'Product', 'Qty', 'Cartons', 'm³'].map((h, i) => `<td style="${td}background:#faf6f5;font-weight:600;${i > 1 ? 'text-align:right;' : ''}">${h}</td>`).join('')}</tr>
${rows.map((r) => `<tr><td style="${td}">${esc(r.po)}</td><td style="${td}">${esc(r.product)}</td><td style="${td}text-align:right;">${esc(r.qty)}</td><td style="${td}text-align:right;">${esc(r.cartons)}</td><td style="${td}text-align:right;">${esc(r.cbm)}</td></tr>`).join('')}</table>` : '';
  const paras = (t) => esc(t).split(/\n{2,}/).map((x) => `<p style="margin:0 0 12px;font-size:15px;line-height:24px;">${x.replace(/\n/g, '<br>')}</p>`).join('');
  const label = (t) => `<p style="margin:0 0 6px;font-size:12px;line-height:18px;color:#73777d;text-transform:uppercase;letter-spacing:.05em;">${esc(t)}</p>`;
  const text = [`Dear ${name || 'Sir or Madam'},`, '', intro, '', ...rows.map((r) => `- ${/^po/i.test(r.po) ? '' : 'PO '}${r.po}${r.product ? ` · ${r.product}` : ''}${r.qty ? ` · ${r.qty} pcs` : ''}${r.cartons ? ` · ${r.cartons} cartons` : ''}${r.cbm ? ` · ${r.cbm} m³` : ''}`), ...(shipment ? ['', `Shipment: ${shipment}`] : []),
    ...(asks.length ? ['', `${listLabel}:`, ...asks.map((x, i) => `  ${i + 1}. ${x}`)] : []), ...(received.length ? ['', `Already received — thank you: ${received.join(', ')}`] : []), '', closing || '', '', 'Thank you,', 'Lulyboo Sourcing'].join('\n');
  return {
    text,
    html: layout({
      english: true,
      preheader: asks.length ? `${listLabel}: ${asks.slice(0, 3).join(', ')}` : 'Shipment confirmation and documents',
      body: `<tr><td style="padding:30px 0 0;"><h1 style="margin:0;font-size:25px;line-height:33px;font-weight:600;">Shipment confirmation &amp; documents</h1></td></tr>
<tr><td style="padding:20px 0 0;"><p style="margin:0 0 12px;font-size:15px;line-height:24px;">Dear ${esc(name || 'Sir or Madam')},</p>${paras(intro)}${table}
${shipment ? `<p style="margin:12px 0 0;font-size:14px;line-height:22px;"><b>Shipment:</b> ${esc(shipment)}</p>` : ''}</td></tr>
${asks.length ? `<tr><td style="padding:18px 0 0;">${label(listLabel)}<ol style="margin:0;padding-left:20px;font-size:15px;line-height:25px;">${asks.map((x) => `<li>${esc(x)}</li>`).join('')}</ol></td></tr>` : ''}
${received.length ? `<tr><td style="padding:16px 0 0;">${label('Already received — thank you')}<p style="margin:0;font-size:14px;line-height:22px;color:#2f8a4c;">${received.map((x) => `✓ ${esc(x)}`).join(' &nbsp;·&nbsp; ')}</p></td></tr>` : ''}
<tr><td style="padding:20px 0 30px;">${closing ? `<p style="margin:0 0 14px;font-size:15px;line-height:24px;">${esc(closing)}</p>` : ''}<p style="margin:0;font-size:15px;line-height:24px;">Thank you,<br>Lulyboo Sourcing</p></td></tr>`,
    }),
  };
}

module.exports = { layout, esc, paymentsDigest, shipmentEmail, noticeEmail, adminEmail, projectEmail, staffInviteEmail, sendEmail, codeEmail, inviteEmail, requestEmail, REQUEST_ITEMS, emailConfigured };

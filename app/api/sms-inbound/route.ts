import { NextResponse } from 'next/server'

// Twilio's incoming-message webhook for the Nova 3 Alerts number.
// Texts from the owner's phone are forwarded to a Claude Code cloud task
// (a pager's "reply" routine, through its API trigger), which reads the text
// and answers it by SMS. Everything else is dropped.
//
// Two pagers share this number: Lazer (the original) and Cloaked. A text goes
// to Cloaked when it starts with "c " / "c:" / "cloaked", or when the newest
// text the number sent the owner was tagged "[Cloaked]". "l " / "lazer"
// forces Lazer. Reminders the owner gives themselves ("remind me ...",
// "todo ...", "reminder: ...") always go to Lazer, which keeps the personal
// to-do list, unless they start with the Cloaked prefix. Anything else goes to
// Lazer, so with the Cloaked vars unset this behaves exactly as before.
//
// Env vars (set in Vercel):
//   SMS_WEBHOOK_SECRET         must match the ?key= on the webhook URL set in Twilio
//   PAGER_OWNER_PHONE          E.164 number allowed to reach the agent, e.g. +15551234567
//   PAGER_FIRE_URL             Lazer reply routine's Fire URL (https://api.anthropic.com/v1/claude_code/routines/<id>/fire)
//   PAGER_FIRE_TOKEN           Lazer reply routine's API trigger token
//   CLOAKED_PAGER_FIRE_URL     Cloaked reply routine's Fire URL (optional)
//   CLOAKED_PAGER_FIRE_TOKEN   Cloaked reply routine's API trigger token (optional)
//   TWILIO_SID                 Twilio API key SID or Account SID (optional; lets
//   TWILIO_CLIENT_SECRET       the relay see which pager texted last)

// Twilio handles these opt-out/help keywords itself; never wake the agent for them.
const RESERVED = new Set([
  'STOP', 'STOPALL', 'UNSUBSCRIBE', 'CANCEL', 'END', 'QUIT', 'REVOKE', 'OPTOUT',
  'START', 'UNSTOP', 'YES', 'HELP', 'INFO',
])

const EMPTY_TWIML = '<?xml version="1.0" encoding="UTF-8"?><Response></Response>'

const CLOAKED_PREFIX = /^(cloaked|c)(:\s*|\s+)/i
const LAZER_PREFIX = /^(lazer|l)(:\s*|\s+)/i
const REMINDER = /^(remind me|reminder|todo|to-do|to do)\b/i
const CLOAKED_TAG = '[Cloaked]'

type Pager = 'lazer' | 'cloaked'

function twiml() {
  return new NextResponse(EMPTY_TWIML, { headers: { 'Content-Type': 'text/xml' } })
}

// Body of the newest text our number sent to the owner, or '' if unknown.
async function lastOutboundText(accountSid: string, ourNumber: string, owner: string): Promise<string> {
  const user = process.env.TWILIO_SID
  const secret = process.env.TWILIO_CLIENT_SECRET
  if (!user || !secret || !accountSid || !ourNumber) return ''
  const params = new URLSearchParams({ From: ourNumber, To: owner, PageSize: '1' })
  try {
    const res = await fetch(
      `https://api.twilio.com/2010-04-01/Accounts/${accountSid}/Messages.json?${params}`,
      { headers: { Authorization: 'Basic ' + Buffer.from(`${user}:${secret}`).toString('base64') } },
    )
    if (!res.ok) {
      console.error('sms-inbound: Twilio lookup failed', res.status)
      return ''
    }
    const data = await res.json()
    return String(data?.messages?.[0]?.body ?? '')
  } catch (err) {
    console.error('sms-inbound: Twilio lookup error', err)
    return ''
  }
}

async function choosePager(body: string, accountSid: string, ourNumber: string, owner: string): Promise<{ pager: Pager; text: string }> {
  const cloakedReady = Boolean(process.env.CLOAKED_PAGER_FIRE_URL && process.env.CLOAKED_PAGER_FIRE_TOKEN)
  if (!cloakedReady) return { pager: 'lazer', text: body }
  if (CLOAKED_PREFIX.test(body)) return { pager: 'cloaked', text: body.replace(CLOAKED_PREFIX, '').trim() || body }
  if (LAZER_PREFIX.test(body)) return { pager: 'lazer', text: body.replace(LAZER_PREFIX, '').trim() || body }
  if (REMINDER.test(body)) return { pager: 'lazer', text: body }
  const last = await lastOutboundText(accountSid, ourNumber, owner)
  return { pager: last.includes(CLOAKED_TAG) ? 'cloaked' : 'lazer', text: body }
}

export async function POST(req: Request) {
  const { searchParams } = new URL(req.url)
  const secret = process.env.SMS_WEBHOOK_SECRET
  if (!secret || searchParams.get('key') !== secret) {
    return new NextResponse('Forbidden', { status: 403 })
  }

  const form = await req.formData()
  const from = String(form.get('From') ?? '')
  const to = String(form.get('To') ?? '')
  const accountSid = String(form.get('AccountSid') ?? '')
  const body = String(form.get('Body') ?? '').trim()
  const sid = String(form.get('MessageSid') ?? '')

  if (from !== process.env.PAGER_OWNER_PHONE || !body || RESERVED.has(body.toUpperCase())) {
    return twiml()
  }

  const { pager, text: ownerText } = await choosePager(body, accountSid, to, from)
  const fireUrl = pager === 'cloaked' ? process.env.CLOAKED_PAGER_FIRE_URL : process.env.PAGER_FIRE_URL
  const fireToken = pager === 'cloaked' ? process.env.CLOAKED_PAGER_FIRE_TOKEN : process.env.PAGER_FIRE_TOKEN
  if (!fireUrl || !fireToken) {
    console.error(`sms-inbound: fire URL or token for the ${pager} pager is not set`)
    return twiml()
  }

  const text = `Text message from the owner's phone (${from}), received ${new Date().toISOString()}, Twilio SID ${sid}:\n\n${ownerText}`
  try {
    const res = await fetch(fireUrl, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${fireToken}`,
        'anthropic-beta': 'experimental-cc-routine-2026-04-01',
        'anthropic-version': '2023-06-01',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ text }),
    })
    if (!res.ok) {
      console.error(`sms-inbound: ${pager} fire failed`, res.status, await res.text())
    }
  } catch (err) {
    console.error(`sms-inbound: ${pager} fire error`, err)
  }

  return twiml()
}

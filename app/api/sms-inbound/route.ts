import { NextResponse } from 'next/server'

// Twilio's incoming-message webhook for the Nova 3 Alerts number.
// Texts from the owner's phone are forwarded to a Claude Code cloud task
// (the "Pager reply" task's API trigger), which reads the text and answers
// it by SMS. Everything else is dropped.
//
// Env vars (set in Vercel):
//   SMS_WEBHOOK_SECRET  must match the ?key= on the webhook URL set in Twilio
//   PAGER_OWNER_PHONE   E.164 number allowed to reach the agent, e.g. +15551234567
//   PAGER_FIRE_URL      the task's Fire URL (https://api.anthropic.com/v1/claude_code/routines/<id>/fire)
//   PAGER_FIRE_TOKEN    the task's API trigger token

// Twilio handles these opt-out/help keywords itself; never wake the agent for them.
const RESERVED = new Set([
  'STOP', 'STOPALL', 'UNSUBSCRIBE', 'CANCEL', 'END', 'QUIT', 'REVOKE', 'OPTOUT',
  'START', 'UNSTOP', 'YES', 'HELP', 'INFO',
])

const EMPTY_TWIML = '<?xml version="1.0" encoding="UTF-8"?><Response></Response>'

function twiml() {
  return new NextResponse(EMPTY_TWIML, { headers: { 'Content-Type': 'text/xml' } })
}

export async function POST(req: Request) {
  const { searchParams } = new URL(req.url)
  const secret = process.env.SMS_WEBHOOK_SECRET
  if (!secret || searchParams.get('key') !== secret) {
    return new NextResponse('Forbidden', { status: 403 })
  }

  const form = await req.formData()
  const from = String(form.get('From') ?? '')
  const body = String(form.get('Body') ?? '').trim()
  const sid = String(form.get('MessageSid') ?? '')

  if (from !== process.env.PAGER_OWNER_PHONE || !body || RESERVED.has(body.toUpperCase())) {
    return twiml()
  }

  const fireUrl = process.env.PAGER_FIRE_URL
  const fireToken = process.env.PAGER_FIRE_TOKEN
  if (!fireUrl || !fireToken) {
    console.error('sms-inbound: PAGER_FIRE_URL or PAGER_FIRE_TOKEN is not set')
    return twiml()
  }

  const text = `Text message from the owner's phone (${from}), received ${new Date().toISOString()}, Twilio SID ${sid}:\n\n${body}`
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
      console.error('sms-inbound: fire failed', res.status, await res.text())
    }
  } catch (err) {
    console.error('sms-inbound: fire error', err)
  }

  return twiml()
}

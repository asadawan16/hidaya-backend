// Smoke test for WhatsApp Chats (controllers/portalWhatsappChatController.js):
// the staff chat with hidden numbers + fee filtering, and the admin inbox.
//
// Covers:
//   - default roles: only admin holds a chat level; everyone else is per person
//   - access levels: own students (tutor) sees only their students' chats;
//     Team access lists and sets levels, refuses own-students without a tutor profile
//   - the fee filter (English, Roman Urdu, Urdu) and what it leaves alone
//   - staff view: no contact number anywhere in a response, fee messages arrive
//     as content-free placeholders, digit searches can't probe a number,
//     a profile name that is a number is dropped, fee media refused, a phone
//     number written in a message or file name is hidden, staff can't send one
//   - full view: numbers, every message, media relay, templates, file upload
//   - unread: shared across the team, staff never clear a fee message,
//     history replays never count, read receipts go to WhatsApp
//   - sending: 24-hour window (ours and Meta's 131047), staff can't send
//     fee talk or templates, template values filled in
//   - the chat list stays derived: rebuilt from the messages alone
//
// Meta is a stubbed global fetch. Runs against a THROWAWAY database
// (hidaya_whatsapp_chats_smoke) and drops it. No server or Meta account needed.
// Run: node scripts/smoke-whatsapp-chats.mjs
import 'dotenv/config'
import mongoose from 'mongoose'
import User from '../models/User.js'
import Role from '../models/Role.js'
import Student from '../models/Student.js'
import WhatsappMessage from '../models/WhatsappMessage.js'
import WhatsappChat from '../models/WhatsappChat.js'
import TutorProfile from '../models/TutorProfile.js'
import Assignment from '../models/Assignment.js'
import { effectivePermissions } from '../middleware/portalAuth.js'
import { DEFAULT_ROLE_PERMISSIONS, USER_GRANTABLE_PERMISSIONS } from '../config/permissions.js'
import { listTeamAccess, setTeamAccess } from '../controllers/portalWhatsappAccessController.js'
import { chatLevel } from '../utils/whatsappAccess.js'
import { processWebhookPayload } from '../controllers/whatsappWebhookController.js'
import {
  listChats, getChatMessages, readChat, sendChatMessage, sendChatMedia, getChatMedia, listChatTemplates,
  archiveChat, removeChat,
} from '../controllers/portalWhatsappChatController.js'
import { listMessages } from '../controllers/portalWhatsappController.js'
import chatRouter from '../routes/portalWhatsappChatRoutes.js'
import { rebuildWhatsappChats } from '../utils/whatsappChats.js'
import { mentionsFees, isFeeMessage } from '../utils/feeFilter.js'
import { maskPhoneNumbers, containsPhoneNumber, NUMBER_HIDDEN } from '../utils/phoneMask.js'

process.env.WHATSAPP_ACCESS_TOKEN = 'TEST_TOKEN'
process.env.WHATSAPP_PHONE_NUMBER_ID = 'PN_TEST'
process.env.WHATSAPP_WABA_ID = 'WABA_TEST'
if (!process.env.MFA_ENCRYPTION_KEY || process.env.MFA_ENCRYPTION_KEY.length !== 64) {
  process.env.MFA_ENCRYPTION_KEY = 'a'.repeat(64)
}

let pass = 0, fail = 0
const ok = (c, m) => { if (c) { pass++; console.log('  ✓', m) } else { fail++; console.error('  ✗', m) } }

// ── Fake Graph API ──────────────────────────────────────────────────────────
const sends = [], readReceipts = [], uploads = []
let seqOut = 0
let mode = 'ok' // ok | reengage
globalThis.fetch = async (input, init = {}) => {
  const url = new URL(String(input))
  const method = init.method || 'GET'
  const path = url.pathname.replace(/^\/v[\d.]+\//, '')
  const json = (status, data) => new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } })

  if (url.hostname === 'lookaside.fbsbx.com') {
    return new Response(Buffer.from('JPEGDATA'), { status: 200, headers: { 'Content-Type': 'image/jpeg' } })
  }
  if (path === 'WABA_TEST/message_templates' && method === 'GET') {
    return json(200, {
      data: [
        { name: 'class_reminder', language: 'en_US', status: 'APPROVED', category: 'UTILITY', components: [{ type: 'BODY', text: "Assalamu alaikum! {{1}}'s class is due at {{2}} today." }] },
        { name: 'fee_reminder', language: 'en_US', status: 'APPROVED', category: 'UTILITY', components: [{ type: 'BODY', text: 'Your fee of {{1}} is due this week.' }] },
        { name: 'pending_one', language: 'en_US', status: 'PENDING', category: 'UTILITY', components: [{ type: 'BODY', text: 'Hi' }] },
      ],
    })
  }
  if (path === 'PN_TEST/messages' && method === 'POST') {
    const body = JSON.parse(init.body)
    if (body.status === 'read') { readReceipts.push(body.message_id); return json(200, { success: true }) }
    if (mode === 'reengage') return json(400, { error: { message: 'Re-engagement message', code: 131047 } })
    sends.push(body)
    return json(200, { messaging_product: 'whatsapp', messages: [{ id: `wamid.OUT_${++seqOut}` }] })
  }
  if (path === 'PN_TEST/media' && method === 'POST') {
    uploads.push(init.body)
    return json(200, { id: 'MEDIA_UP_1' })
  }
  if (path === 'MEDIA_IN_1' || path === 'MEDIA_IN_2') {
    return json(200, { url: `https://lookaside.fbsbx.com/whatsapp_business/attachments/?mid=${path}`, mime_type: 'image/jpeg' })
  }
  if (path === 'MEDIA_GONE') return json(404, { error: { message: 'Media not found', code: 100 } })
  return json(404, { error: { message: `unstubbed ${method} ${path}` } })
}

const SMOKE_DB = 'hidaya_whatsapp_chats_smoke'
await mongoose.connect(process.env.MONGODB_URI, { dbName: SMOKE_DB })
if (mongoose.connection.name !== SMOKE_DB) {
  console.error(`Refusing to run: connected to "${mongoose.connection.name}", expected "${SMOKE_DB}"`)
  process.exit(1)
}
await mongoose.connection.dropDatabase()
await Promise.all([WhatsappMessage.syncIndexes(), WhatsappChat.syncIndexes(), User.syncIndexes()])

const call = async (handler, req) => {
  let status = 200, out, headers = {}
  const res = {
    status(c) { status = c; return this },
    json(b) { out = b; return this },
    set(h) { Object.assign(headers, h); return this },
    send(b) { out = b; return this },
  }
  await handler({ method: 'GET', path: '/', headers: {}, query: {}, params: {}, body: {}, ...req }, res)
  return { status, body: out, headers }
}

// Webhook helpers
let seqIn = 0
const nowTs = (agoSec = 0) => String(Math.floor(Date.now() / 1000) - agoSec)
const inbound = (from, name, messages) => processWebhookPayload({
  object: 'whatsapp_business_account',
  entry: [{ changes: [{ field: 'messages', value: { metadata: { phone_number_id: 'PN_TEST' }, contacts: [{ wa_id: from, profile: { name } }], messages } }] }],
})
// A message has to be newer than the archive / removal it follows, at WhatsApp's
// one-second precision — a fast local database does both in the same second.
const nextSecond = () => new Promise(r => setTimeout(r, 1100))
const txt = (from, body, agoSec = 0) => ({ id: `wamid.IN_${++seqIn}`, from, timestamp: nowTs(agoSec), type: 'text', text: { body } })
const media = (from, type, payload, agoSec = 0) => ({ id: `wamid.IN_${++seqIn}`, from, timestamp: nowTs(agoSec), type, [type]: payload })

const MOTHER = '447700900999'
const LEAD = '923331234567'
const ODD = '15550001111'
const OLD = '923009998888'
const NUMBERS = [MOTHER, '7700900999', LEAD, '3331234567', ODD, OLD]

try {
  // ── Fee filter ────────────────────────────────────────────────────────────
  console.log('\nFee filter')
  const fees = ['Fee for November?', 'I have paid', 'Rs 5000 bhej diye', '$40 sent', 'fees jama karwa di hai', 'paisay bhej diye',
    'فیس جمع کروا دی ہے', 'ادائیگی ہو گئی', '5 hazar bhej diye', 'jazzcash kar diya', 'can I pay tomorrow', 'PKR5000']
  const plain = ['Assalamu alaikum', 'Please pay attention in class', 'Class is due at 8 PM', 'Report card kab milega?',
    'Aaj sar mein dard hai', 'نماز ادا کر کے آتا ہوں', 'جمعہ کو چھٹی ہے', 'He feels sick today', 'Homework done, 5 pages']
  ok(fees.every(mentionsFees), `catches fee talk (${fees.length} samples: English, Roman Urdu, Urdu)`)
  ok(!plain.some(mentionsFees), `leaves ordinary class talk alone (${plain.length} samples)`)
  ok(isFeeMessage({ templateName: 'fee_reminder' }) && isFeeMessage({ media: { filename: 'Fee Receipt.pdf' } }), 'template names and file names count')

  // ── Roles ─────────────────────────────────────────────────────────────────
  console.log('\nDefault roles')
  ok(['principal', 'coordinator', 'qci', 'qcm', 'tutor'].every(k => chatLevel(DEFAULT_ROLE_PERMISSIONS[k]) === 'none'), 'no staff or tutor role has a chat level by default — given per person')
  ok(chatLevel(DEFAULT_ROLE_PERMISSIONS.admin) === 'full' && chatLevel(DEFAULT_ROLE_PERMISSIONS.super_admin) === 'full', 'admin and super admin: full inbox')
  ok(!DEFAULT_ROLE_PERMISSIONS.admin.includes('whatsapp.chat_own') && !DEFAULT_ROLE_PERMISSIONS.admin.includes('whatsapp.reminder'), 'admin is not given the tutor-only grants')
  ok(['whatsapp.chat', 'whatsapp.chat_own', 'whatsapp.inbox'].every(p => USER_GRANTABLE_PERMISSIONS.includes(p)), 'every chat level can be given to one person')

  // ── Fixtures ──────────────────────────────────────────────────────────────
  const roles = {}
  for (const key of ['admin', 'qci']) roles[key] = await Role.create({ key, name: key, permissions: DEFAULT_ROLE_PERMISSIONS[key], system: true })
  const adminUser = await User.create({ email: 'admin@x.test', password: 'secret123', displayName: 'Admin', roles: [roles.admin._id] })
  // The QCI's chat access is a per-person grant (Team access), not her role
  const qciUser = await User.create({ email: 'qci@x.test', password: 'secret123', displayName: 'Ayesha QCI', roles: [roles.qci._id], extraPermissions: ['whatsapp.chat'] })
  const loadReq = async (userId) => {
    const user = await User.findById(userId).populate('roles').lean()
    return { user, userId: user._id, userPermissions: effectivePermissions(user) }
  }
  const staff = await loadReq(qciUser._id)
  const admin = await loadReq(adminUser._id)

  const hamza = await Student.create({
    name: 'Hamza Raza', rollNo: 'HID518', status: 'active', country: 'United Kingdom', timezone: 'Europe/London',
    whatsappNumber: '+44 7700 900123',
    guardians: [{ relation: 'mother', name: 'Sara', phone: '+44 7700 900999', isWhatsappRecipient: true }],
  })

  await inbound(MOTHER, 'Sara Raza', [
    txt(MOTHER, "Assalamu alaikum, can Hamza's class move to 9 PM tomorrow?", 300),
    txt(MOTHER, 'November fees sent through JazzCash', 240),
    media(MOTHER, 'image', { id: 'MEDIA_IN_1', mime_type: 'image/jpeg', caption: "Today's homework" }, 180),
    media(MOTHER, 'document', { id: 'MEDIA_IN_2', mime_type: 'application/pdf', filename: 'Fee Receipt.pdf' }, 120),
  ])
  await inbound(LEAD, 'Imran', [txt(LEAD, 'Do you teach Tajweed online?', 2 * 86400)])
  await inbound(ODD, '+1 555 000 1111', [media(ODD, 'image', { id: 'MEDIA_GONE', mime_type: 'image/jpeg' }, 60)])
  await processWebhookPayload({
    object: 'whatsapp_business_account',
    entry: [{ changes: [{ field: 'history', value: { metadata: { phone_number_id: 'PN_TEST' }, history: [{ metadata: { progress: 100 }, threads: [{ id: OLD, messages: [{ id: 'wamid.H1', from: OLD, timestamp: nowTs(90 * 86400), type: 'text', text: { body: 'Old chat' } }] }] }] } }] }],
  })

  // ── Staff list ────────────────────────────────────────────────────────────
  console.log('\nStaff view — chat list')
  let r = await call(listChats, staff)
  const chatOf = (list, name) => list.find(c => c.name === name)
  let blob = JSON.stringify(r.body)
  ok(r.status === 200 && r.body.view === 'staff' && r.body.chats.length === 4, 'four chats, staff view')
  ok(!NUMBERS.some(n => blob.includes(n)), 'no contact number anywhere in the response')
  ok(!/jazzcash|Fee Receipt/i.test(blob), 'no fee message content in the response')
  const hamzaStaff = chatOf(r.body.chats, 'Hamza Raza')
  ok(hamzaStaff?.label === 'Mother' && hamzaStaff.student?.rollNo === 'HID518', 'linked to the student, shown as Mother')
  ok(hamzaStaff?.unread === 2, 'unread counts only what staff can see (2 of 4)')
  ok(hamzaStaff?.preview?.hidden === 'fees' && hamzaStaff.preview.text === undefined, 'a fee message as the preview is a placeholder')
  ok(chatOf(r.body.chats, 'Imran')?.window.open === false, 'a contact silent for 2 days: reply window closed')
  ok(!!chatOf(r.body.chats, 'Unknown contact'), 'a profile name that is a phone number is not shown')
  const oldChat = r.body.chats.find(c => c.name === 'Unknown contact' && c.unread === 0)
  ok(!!oldChat, 'the history replay chat is there with nothing unread')

  r = await call(listChats, { ...staff, query: { q: 'HID518' } })
  ok(r.body.chats.length === 1 && r.body.chats[0].name === 'Hamza Raza', 'search by roll number')
  r = await call(listChats, { ...staff, query: { q: '900999' } })
  ok(r.body.chats.length === 0, 'staff cannot find a chat by digits of its number')
  r = await call(listChats, { ...staff, query: { filter: 'students' } })
  ok(r.body.chats.length === 1, 'Students filter')
  r = await call(listChats, { ...staff, query: { filter: 'unread' } })
  ok(r.body.chats.length === 3 && r.body.chats.every(c => c.unread > 0), 'Unread filter skips the history chat')

  // ── Full list ─────────────────────────────────────────────────────────────
  console.log('\nFull view — chat list')
  r = await call(listChats, admin)
  const hamzaFull = chatOf(r.body.chats, 'Hamza Raza')
  ok(r.body.view === 'full' && hamzaFull?.waId === MOTHER, 'full view carries the number')
  ok(hamzaFull?.unread === 4 && hamzaFull.preview?.media?.filename === 'Fee Receipt.pdf', 'every message counts and shows')
  ok(r.body.chats.find(c => c.waId === ODD)?.name === '+1 555 000 1111', 'full view keeps a numeric profile name as given')
  r = await call(listChats, { ...admin, query: { q: '900999' } })
  ok(r.body.chats.length === 1, 'full view finds a chat by digits')

  // ── Thread ────────────────────────────────────────────────────────────────
  console.log('\nThread')
  const hamzaChat = await WhatsappChat.findOne({ waId: MOTHER }).lean()
  const params = { id: String(hamzaChat._id) }
  r = await call(getChatMessages, { ...staff, params })
  blob = JSON.stringify(r.body)
  const hidden = r.body.messages.filter(m => m.hidden === 'fees')
  ok(r.body.messages.length === 4 && hidden.length === 2, 'staff: 4 messages, 2 hidden')
  ok(hidden.every(m => m.text === undefined && m.media === undefined), 'a hidden message carries no text and no file')
  ok(!NUMBERS.some(n => blob.includes(n)) && r.body.chat.waId === undefined, 'staff thread: no number')
  ok(r.body.chat.window.open && !r.body.chat.canSendTemplates && !r.body.chat.canSendMedia, 'staff: text replies only')
  const photo = r.body.messages.find(m => m.type === 'image')
  ok(photo?.media?.available && photo.text === "Today's homework", 'a photo with an ordinary caption is visible')

  r = await call(getChatMessages, { ...admin, params })
  ok(r.body.messages.every(m => !m.hidden) && r.body.chat.waId === MOTHER && r.body.chat.canSendMedia, 'full view: everything')
  const feeDoc = r.body.messages.find(m => m.type === 'document')

  // ── Media ─────────────────────────────────────────────────────────────────
  console.log('\nMedia')
  r = await call(getChatMedia, { ...staff, params: { messageId: String(photo._id) } })
  ok(r.status === 200 && Buffer.isBuffer(r.body) && r.body.toString() === 'JPEGDATA' && r.headers['Content-Type'] === 'image/jpeg', 'staff can open a homework photo')
  r = await call(getChatMedia, { ...staff, params: { messageId: String(feeDoc._id) } })
  ok(r.status === 403, 'staff cannot download the fee receipt')
  r = await call(getChatMedia, { ...admin, params: { messageId: String(feeDoc._id) } })
  ok(r.status === 200, 'the admin can')
  const gone = await WhatsappMessage.findOne({ waId: ODD }).lean()
  r = await call(getChatMedia, { ...admin, params: { messageId: String(gone._id) } })
  ok(r.status === 410, 'expired media: 410')

  // ── Read state ────────────────────────────────────────────────────────────
  console.log('\nUnread')
  r = await call(readChat, { ...staff, params })
  ok(r.body.marked === 2, 'staff opening the chat marks the 2 they can see')
  // The read receipt is fire-and-forget — give it up to 3 s to land
  for (let i = 0; i < 30 && !readReceipts.length; i++) await new Promise(res => setTimeout(res, 100))
  ok(readReceipts.length === 1 && readReceipts[0] === 'wamid.IN_3', 'one read receipt, for the newest message staff could see')
  ok((await WhatsappChat.findById(hamzaChat._id).lean()).unreadCount === 2, 'the 2 fee messages stay unread for the admin')
  r = await call(listChats, staff)
  ok(chatOf(r.body.chats, 'Hamza Raza').unread === 0, 'staff see nothing unread now')
  r = await call(readChat, { ...admin, params })
  ok(r.body.marked === 2 && (await WhatsappChat.findById(hamzaChat._id).lean()).unreadCount === 0, 'the admin opening it clears the rest')

  // ── Sending ───────────────────────────────────────────────────────────────
  console.log('\nSending')
  r = await call(sendChatMessage, { ...staff, params, body: { text: 'Wa alaikum assalam, yes, 9 PM works.' } })
  ok(r.status === 201 && sends.at(-1)?.to === MOTHER && sends.at(-1)?.text?.body.startsWith('Wa alaikum'), 'staff reply goes to the contact')
  ok(r.body.message.sentBy?.name === 'Ayesha QCI' && !JSON.stringify(r.body).includes(MOTHER), 'reply shows who sent it, never the number')
  const stored = await WhatsappMessage.findOne({ wamid: `wamid.OUT_${seqOut}` }).lean()
  ok(String(stored?.sentBy) === String(qciUser._id) && String(stored.studentId) === String(hamza._id), 'stored with the sender and the student')

  const before = sends.length
  r = await call(sendChatMessage, { ...staff, params, body: { text: 'The fee is Rs 5000 this month' } })
  ok(r.status === 422 && r.body.code === 'fee_topic' && sends.length === before, 'staff cannot send fee talk')
  r = await call(sendChatMessage, { ...staff, params, body: { type: 'template', templateName: 'class_reminder', params: ['a', 'b'] } })
  ok(r.status === 403, 'staff cannot send templates')

  const leadChat = await WhatsappChat.findOne({ waId: LEAD }).lean()
  r = await call(sendChatMessage, { ...staff, params: { id: String(leadChat._id) }, body: { text: 'Yes we do!' } })
  ok(r.status === 409 && r.body.code === 'window_closed' && sends.length === before, 'window closed: free text refused before calling Meta')

  r = await call(listChatTemplates, admin)
  ok(r.body.templates.map(t => t.name).join() === 'class_reminder,fee_reminder', 'only approved templates are offered')
  r = await call(sendChatMessage, { ...admin, params: { id: String(leadChat._id) }, body: { type: 'template', templateName: 'fee_reminder', params: [] } })
  ok(r.status === 400, 'template values are required')
  r = await call(sendChatMessage, { ...admin, params: { id: String(leadChat._id) }, body: { type: 'template', templateName: 'fee_reminder', params: ['Rs 5,000'] } })
  ok(r.status === 201 && sends.at(-1)?.template?.components?.[0]?.parameters?.[0]?.text === 'Rs 5,000', 'admin sends a template outside the window')
  ok(r.body.message.text === 'Your fee of Rs 5,000 is due this week.', 'stored as the text the contact saw')
  r = await call(getChatMessages, { ...staff, params: { id: String(leadChat._id) } })
  ok(r.body.messages.at(-1)?.hidden === 'fees', '...and staff see it hidden')

  mode = 'reengage'
  r = await call(sendChatMessage, { ...admin, params, body: { text: 'One more thing' } })
  ok(r.status === 409 && r.body.code === 'window_closed', "Meta's 131047 becomes the window-closed message")
  mode = 'ok'

  // Legacy template rows that stored only the values
  await WhatsappMessage.create({
    wamid: 'wamid.LEGACY', direction: 'out', waId: MOTHER, type: 'template', templateName: 'class_reminder',
    text: 'Hamza · 8:30 PM', status: 'read', timestamp: new Date(),
  })
  r = await call(getChatMessages, { ...staff, params })
  ok(r.body.messages.at(-1)?.text === "Assalamu alaikum! Hamza's class is due at 8:30 PM today.", 'a template stored as values reads as the full message')

  // ── Media upload ──────────────────────────────────────────────────────────
  console.log('\nMedia upload')
  const png = Buffer.from('89504e47', 'hex')
  r = await call(sendChatMedia, { ...admin, params, headers: { 'content-type': 'image/png' }, query: { filename: 'hw.png', caption: 'Well done Hamza!' }, body: png })
  ok(r.status === 201 && uploads.length === 1 && sends.at(-1)?.image?.id === 'MEDIA_UP_1' && sends.at(-1).image.caption === 'Well done Hamza!', 'admin sends a photo')
  ok(r.body.message.type === 'image' && r.body.message.media?.available, 'stored as an image with its media id')
  r = await call(sendChatMedia, { ...admin, params, headers: { 'content-type': 'application/zip' }, body: png })
  ok(r.status === 415, 'unsupported file type refused')
  r = await call(sendChatMedia, { ...admin, params, headers: { 'content-type': 'image/jpeg' }, body: Buffer.alloc(6 * 1024 * 1024) })
  ok(r.status === 413, 'photo over 5 MB refused')

  // ── Statuses + derived list ───────────────────────────────────────────────
  console.log('\nStatuses + rebuild')
  await processWebhookPayload({ object: 'whatsapp_business_account', entry: [{ changes: [{ field: 'messages', value: { statuses: [{ id: 'wamid.OUT_1', status: 'delivered', timestamp: nowTs() }] } }] }] })
  ok((await WhatsappMessage.findOne({ wamid: 'wamid.OUT_1' }).lean()).status === 'delivered', 'delivery tick recorded')

  const snapshot = await WhatsappChat.find().sort({ waId: 1 }).select('waId unreadCount lastMessage studentId contactName -_id').lean()
  await WhatsappChat.deleteMany({})
  const built = await rebuildWhatsappChats()
  const rebuilt = await WhatsappChat.find().sort({ waId: 1 }).select('waId unreadCount lastMessage studentId contactName -_id').lean()
  ok(built === 4 && JSON.stringify(rebuilt) === JSON.stringify(snapshot), 'the chat list rebuilds identically from the messages')

  r = await call(getChatMessages, { ...staff, params: { id: 'nope' } })
  ok(r.status === 404, 'bad chat id: 404')

  // ── Access levels: a tutor's own students ─────────────────────────────────
  console.log('\nOwn students (tutor) + Team access')
  roles.tutor = await Role.create({ key: 'tutor', name: 'Tutor', permissions: DEFAULT_ROLE_PERMISSIONS.tutor, system: true })
  const tutorUser = await User.create({ email: 'tutor@x.test', password: 'secret123', displayName: 'Bilal Tutor', roles: [roles.tutor._id] })
  const tutorProfile = await TutorProfile.create({ tutorId: 'T01', userId: tutorUser._id, name: 'Bilal Ahmed' })
  const otherUser = await User.create({ email: 'other@x.test', password: 'secret123', displayName: 'Other Tutor', roles: [roles.tutor._id] })
  const otherProfile = await TutorProfile.create({ tutorId: 'T02', userId: otherUser._id, name: 'Other Tutor' })
  // The chat list was rebuilt above, so look the chat up again
  const motherChat = { id: String((await WhatsappChat.findOne({ waId: MOTHER }).lean())._id) }
  const noProfile = await User.create({ email: 'coord@x.test', password: 'secret123', displayName: 'Coordinator', roles: [roles.qci._id] })

  let tutor = await loadReq(tutorUser._id)
  ok(chatLevel(tutor.userPermissions) === 'none', 'a tutor starts with no chat access')

  r = await call(listTeamAccess, admin)
  const rowOf = (name) => r.body.users.find(u => u.displayName === name)
  ok(r.status === 200 && rowOf('Bilal Tutor')?.tutor?.tutorId === 'T01' && rowOf('Bilal Tutor').chat.level === 'none', 'Team access lists the tutor, no access')
  ok(rowOf('Ayesha QCI')?.chat.level === 'all' && rowOf('Ayesha QCI').chat.personal === 'all' && rowOf('Ayesha QCI').chat.fromRole === 'none', 'the QCI shows her personal level')
  ok(rowOf('Admin')?.chat.fromRole === 'full', "the admin's level comes from the role")

  r = await call(setTeamAccess, { ...admin, body: { userIds: [String(noProfile._id)], level: 'own' } })
  ok(r.body.updated === 0 && r.body.skipped.length === 1, 'own students refused without a tutor profile')
  r = await call(setTeamAccess, { ...admin, body: { userIds: [String(tutorUser._id)], level: 'sideways' } })
  ok(r.status === 400, 'an unknown level is refused')
  r = await call(setTeamAccess, { ...admin, body: { userIds: [String(tutorUser._id)], level: 'own' } })
  ok(r.status === 200 && r.body.updated === 1, 'tutor set to own students')
  tutor = await loadReq(tutorUser._id)
  ok(chatLevel(tutor.userPermissions) === 'own', '…and it takes effect')

  r = await call(listChats, tutor)
  ok(r.status === 200 && r.body.chats.length === 0 && r.body.scope === 'own', 'no assigned students yet: an empty list')
  await Assignment.create({ studentId: hamza._id, tutorId: otherProfile._id, track: 'nazra' })
  tutor = await loadReq(tutorUser._id)
  r = await call(listChats, tutor)
  ok(r.body.chats.length === 0, "another tutor's student stays hidden")
  r = await call(getChatMessages, { ...tutor, params: motherChat })
  ok(r.status === 404, 'opening that chat by id: 404')

  await Assignment.create({ studentId: hamza._id, tutorId: tutorProfile._id, track: 'qaida', approvalStatus: 'pending_approval' })
  tutor = await loadReq(tutorUser._id)
  r = await call(listChats, tutor)
  ok(r.body.chats.length === 0, 'an assignment still awaiting approval does not count')

  await Assignment.create({ studentId: hamza._id, tutorId: tutorProfile._id, track: 'nazra' })
  tutor = await loadReq(tutorUser._id)
  r = await call(listChats, tutor)
  blob = JSON.stringify(r.body)
  ok(r.body.chats.length === 1 && r.body.chats[0].name === 'Hamza Raza' && r.body.view === 'staff', "their own student's chat, staff view")
  ok(!NUMBERS.some(n => blob.includes(n)) && !/jazzcash/i.test(blob), 'still no number and no fee text')
  r = await call(getChatMessages, { ...tutor, params: motherChat })
  ok(r.status === 200 && r.body.messages.length > 0, 'and they can open it')
  const leadRow = await WhatsappChat.findOne({ waId: LEAD }).lean()
  r = await call(getChatMessages, { ...tutor, params: { id: String(leadRow._id) } })
  ok(r.status === 404, 'an unknown contact (lead) is not theirs')
  const imageMsg = await WhatsappMessage.findOne({ waId: MOTHER, type: 'image', direction: 'in' }).lean()
  r = await call(getChatMedia, { ...tutor, params: { messageId: String(imageMsg._id) } })
  ok(r.status === 200, "a photo in their student's chat opens")
  const leadMsg = await WhatsappMessage.create({ wamid: 'wamid.LEADIMG', direction: 'in', waId: LEAD, type: 'image', media: { id: 'MEDIA_IN_1', mimeType: 'image/jpeg' }, timestamp: new Date() })
  r = await call(getChatMedia, { ...tutor, params: { messageId: String(leadMsg._id) } })
  ok(r.status === 404, "a file from someone else's chat: 404")

  await call(setTeamAccess, { ...admin, body: { userIds: [String(tutorUser._id)], level: 'full' } })
  tutor = await loadReq(tutorUser._id)
  ok(chatLevel(tutor.userPermissions) === 'full' && (await call(listChats, tutor)).body.view === 'full', 'raised to full inbox')
  await call(setTeamAccess, { ...admin, body: { userIds: [String(tutorUser._id)], level: 'none' } })
  ok((await User.findById(tutorUser._id).lean()).extraPermissions.length === 0, 'set back to none: every chat grant removed')
  await User.updateOne({ _id: tutorUser._id }, { $addToSet: { extraPermissions: 'whatsapp.reminder' } })
  await call(setTeamAccess, { ...admin, body: { userIds: [String(tutorUser._id)], level: 'own' } })
  ok((await User.findById(tutorUser._id).lean()).extraPermissions.sort().join() === 'whatsapp.chat_own,whatsapp.reminder', 'changing the level keeps their reminder grant')

  // ── Archive and remove from the portal ────────────────────────────────────
  console.log('\nArchive and remove')
  const leadId = String((await WhatsappChat.findOne({ waId: LEAD }).lean())._id)
  const inList = async (req, query = {}) => (await call(listChats, { ...req, query })).body.chats.some(c => String(c._id) === leadId)

  // The route guard: only the full inbox may archive or remove
  const guardOf = (path, method) => chatRouter.stack.find(l => l.route?.path === path && l.route.methods[method])?.route.stack[0].handle
  const blocked = async (guard, req) => { let status = 200; let passed = false; await guard(req, { status(c) { status = c; return this }, json() { return this } }, () => { passed = true }); return !passed && status === 403 }
  ok(await blocked(guardOf('/:id/archive', 'post'), staff) && await blocked(guardOf('/:id', 'delete'), staff), 'staff (all chats) cannot archive or remove')
  ok(!(await blocked(guardOf('/:id/archive', 'post'), admin)), 'the full inbox can')
  r = await call(getChatMessages, { ...staff, params: { id: leadId } })
  ok(r.body.chat.canManage === false, 'staff are not offered the actions')

  ok(await inList(admin) && await inList(staff), 'before: the chat is in everyone\'s list')
  r = await call(archiveChat, { ...admin, params: { id: leadId }, body: { archived: true } })
  ok(r.body.archived === true && !(await inList(admin)) && !(await inList(staff)), 'archived: gone from the main list, for everyone')
  r = await call(listChats, { ...admin, query: { filter: 'archived' } })
  ok(r.body.chats.length === 1 && String(r.body.chats[0]._id) === leadId && r.body.archivedCount === 1, 'listed under Archived, with a count')
  ok((await call(listChats, admin)).body.archivedCount === 1, 'the main list reports the archived count too')
  r = await call(getChatMessages, { ...admin, params: { id: leadId } })
  ok(r.body.chat.archived === true && r.body.chat.canManage === true && r.body.messages.length > 0, 'an archived chat still opens, marked archived')

  await nextSecond() // WhatsApp timestamps are whole seconds
  await inbound(LEAD, 'Imran', [txt(LEAD, 'Hello? Any update on Tajweed classes?')])
  ok(await inList(admin) && !(await WhatsappChat.findById(leadId).lean()).archivedAt, 'a new message from the contact un-archives it')
  await call(archiveChat, { ...admin, params: { id: leadId }, body: { archived: true } })
  await call(archiveChat, { ...admin, params: { id: leadId }, body: { archived: false } })
  ok(await inList(admin), 'unarchive by hand')

  const leadRows = await WhatsappMessage.countDocuments({ waId: LEAD })
  r = await call(removeChat, { ...admin, params: { id: leadId } })
  ok(r.body.removed === true && !(await inList(admin)) && !(await inList(admin, { filter: 'archived' })), 'removed: in no list at all')
  ok(await WhatsappMessage.countDocuments({ waId: LEAD }) === leadRows, '…but nothing is deleted from the database')
  ok(await WhatsappMessage.countDocuments({ waId: LEAD, direction: 'in', readByStaffAt: null }) === 0, 'its unread messages stop counting')
  r = await call(getChatMessages, { ...admin, params: { id: leadId } })
  ok(r.body.messages.length === 0, 'opening it shows none of the old messages')
  r = await call(listMessages, { ...admin, query: { limit: 100 } })
  ok(!r.body.messages.some(m => m.waId === LEAD), 'the WhatsApp page\'s latest conversations leave them out too')
  await rebuildWhatsappChats()
  ok(!(await inList(admin)), 'a chat-list rebuild does not bring it back')

  await nextSecond() // WhatsApp timestamps are whole seconds
  await inbound(LEAD, 'Imran', [txt(LEAD, 'Assalamu alaikum, I would like to book a trial')])
  r = await call(listChats, admin)
  const back = r.body.chats.find(c => String(c._id) === leadId)
  ok(back && back.unread === 1, 'a new message brings the chat back, with just that one unread')

  // ── Phone numbers inside messages ─────────────────────────────────────────
  console.log('\nPhone numbers written in messages')
  ok(maskPhoneNumbers('save my number 0300-5010415') === `save my number ${NUMBER_HIDDEN}`, 'a Pakistani number with a dash')
  ok(maskPhoneNumbers('+92 300 501 0415, or +1 (555) 123-4567, or 00447911123456').split(NUMBER_HIDDEN).length === 4, 'international numbers, spaces and brackets')
  ok(maskPhoneNumbers('mera number ۰۳۰۰۵۰۱۰۴۱۵ hai') === `mera number ${NUMBER_HIDDEN} hai`, 'a number in Urdu digits')
  const ordinary = 'Class on 06-11-2026 at 8:30, roll no HID518, page 12, 2026.11.06'
  ok(maskPhoneNumbers(ordinary) === ordinary && !containsPhoneNumber(ordinary), 'dates, times, roll numbers and page numbers are left alone')

  await inbound(MOTHER, 'Sara Raza', [
    txt(MOTHER, 'Aoa\nPlease save my contact number 0300-5010415'),
    { ...media(MOTHER, 'document', { id: 'MEDIA_CV', mime_type: 'application/pdf', filename: 'CV 03005010415.pdf' }) },
  ])
  // The rebuild above gave every chat a new id
  const mother = { id: String((await WhatsappChat.findOne({ waId: MOTHER }).lean())._id) }
  r = await call(getChatMessages, { ...staff, params: mother })
  blob = JSON.stringify(r.body)
  const said =r.body.messages.find(m => m.text?.startsWith('Aoa'))
  ok(said?.text === `Aoa\nPlease save my contact number ${NUMBER_HIDDEN}` && !blob.includes('5010415'), 'staff: the number in the message is hidden')
  ok(r.body.messages.find(m => m.type === 'document' && m.media?.filename?.startsWith('CV'))?.media.filename === `CV ${NUMBER_HIDDEN}.pdf`, 'staff: …and in a file name')
  r = await call(listChats, staff)
  ok(!JSON.stringify(r.body).includes('5010415'), 'staff: no number in the chat list preview either')
  r = await call(getChatMessages, { ...admin, params: mother })
  ok(r.body.messages.some(m => m.text?.includes('0300-5010415')), 'the admin inbox shows the message as it was sent')
  const sentBefore = sends.length
  r = await call(sendChatMessage, { ...staff, params: mother, body: { text: 'You can call me on 0321 7654321' } })
  ok(r.status === 422 && r.body.code === 'phone_number' && sends.length === sentBefore, 'staff cannot send a phone number')
  r = await call(getChatMessages, { ...admin, params: { id: leadId } })
  ok(r.body.messages.length === 1 && /book a trial/.test(r.body.messages[0].text), '…showing only what came after the removal')
} catch (err) {
  fail++
  console.error(err)
} finally {
  await mongoose.connection.dropDatabase()
  await mongoose.disconnect()
  console.log(`\n${pass} passed, ${fail} failed`)
  process.exit(fail ? 1 : 0)
}

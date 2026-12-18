import { Router } from 'express'
import { aiEvents, aiRecordingUploadUrl, aiRecordingDone, getRoomState, roomChat, roomAdmit, roomRemove, roomEnd, roomIdle, roomWhisper, roomPoint, roomDevice } from '../controllers/classroomController.js'

// PUBLIC mount (/api/classroom) — no portal auth. Each route authenticates
// itself: the AI worker with CLASSROOM_AI_SECRET, a browser in a class with the
// LiveKit token we issued for that class. The LiveKit webhook is mounted in
// index.js (it needs the raw body, before express.json).
const router = Router()

router.post('/ai/events', aiEvents)
router.post('/ai/recording/upload-url', aiRecordingUploadUrl)
router.post('/ai/recording/done', aiRecordingDone)

router.get('/room/state', getRoomState)
router.post('/room/chat', roomChat)
router.post('/room/admit', roomAdmit)
router.post('/room/remove', roomRemove)
router.post('/room/end', roomEnd)
router.post('/room/idle', roomIdle)
router.post('/room/whisper', roomWhisper)
router.post('/room/point', roomPoint)
router.post('/room/device', roomDevice)

export default router

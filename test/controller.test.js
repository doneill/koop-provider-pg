const Controller = require('../src/controller')

jest.mock('../src/db', () => ({
  db: {
    data: {
      checkHealth: jest.fn()
    }
  }
}))

jest.mock('../src/utils/logger', () => ({
  createLogger: jest.fn(() => ({
    warn: jest.fn(),
    error: jest.fn(),
    info: jest.fn(),
    debug: jest.fn()
  }))
}))

const { db } = require('../src/db')

describe('Controller', () => {
  let controller
  let mockRes

  beforeEach(() => {
    controller = new Controller({})
    mockRes = {
      status: jest.fn().mockReturnThis(),
      json: jest.fn().mockReturnThis()
    }
    jest.clearAllMocks()
  })

  describe('health', () => {
    test('returns 200 when database check succeeds', async () => {
      db.data.checkHealth.mockResolvedValue(true)

      await controller.health({}, mockRes)

      expect(db.data.checkHealth).toHaveBeenCalledTimes(1)
      expect(mockRes.status).toHaveBeenCalledWith(200)
      expect(mockRes.json).toHaveBeenCalledWith({
        status: 'ok',
        db: 'connected'
      })
    })

    test('returns 503 when database check fails', async () => {
      db.data.checkHealth.mockRejectedValue(new Error('only TLS connections are allowed'))

      await controller.health({}, mockRes)

      expect(mockRes.status).toHaveBeenCalledWith(503)
      expect(mockRes.json).toHaveBeenCalledWith({
        status: 'error',
        db: 'disconnected',
        message: 'only TLS connections are allowed'
      })
    })
  })
})

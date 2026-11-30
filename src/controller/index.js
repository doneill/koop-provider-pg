const { db } = require('../db')
const { createLogger } = require('../utils/logger')

const log = createLogger('Controller')

class Controller {
  constructor (model) {
    this.model = model
  }

  async health (req, res) {
    try {
      await db.data.checkHealth()
      return res.status(200).json({
        status: 'ok',
        db: 'connected'
      })
    } catch (error) {
      log.error('Database health check failed', error)
      return res.status(503).json({
        status: 'error',
        db: 'disconnected',
        message: error.message
      })
    }
  }
}

module.exports = Controller

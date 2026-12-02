const _ = require('lodash')
const { db } = require('../db')
const { createLogger } = require('../utils/logger')
const { ValidationError, DataNotFoundError, DatabaseError } = require('../utils/errors')
const { buildQueryOptions } = require('../utils/queryBuilder')

const log = createLogger('Model')

const DEFAULT_MAX_LIMIT = 2000

class Model {
  constructor () { }

  getData (req, callback) {
    const splitPath = req.params.id.split('.')
    const schema = splitPath[0]
    const table = splitPath[1]
    const id = process.env.PG_OBJECTID || 'gid'
    const pgLimit = parseInt(process.env.PG_LIMIT || DEFAULT_MAX_LIMIT, 10)

    if (!table) {
      const error = new ValidationError('The "id" parameter must be in the form of "schema.table"', {
        providedId: req.params.id,
        schema,
        table
      })
      log.warn('Request validation failed', {
        errorType: error.name,
        message: error.message,
        details: error.details
      })
      return callback(error)
    }

    // Handle async database operations with proper callback handling
    this.processDataRequest(schema, table, id, pgLimit, req, callback)
  }

  async processDataRequest (schema, table, id, maxLimit, req, callback) {
    // Support legacy 5-arg signature: (schema, table, id, limit, callback)
    if (typeof req === 'function') {
      callback = req
      req = { params: {}, query: {} }
    }

    const reqQuery = (req && req.query) || {}
    const reqParams = (req && req.params) || {}

    try {
      const geomColumnName = await db.data.getGeometryColumnName(schema, table)
      const hasGeometry = Boolean(geomColumnName && geomColumnName.f_geometry_column && geomColumnName.srid)
      const geom = hasGeometry ? geomColumnName.f_geometry_column : null
      const srid = hasGeometry ? geomColumnName.srid : null
      const fullTable = schema + '.' + table

      if (!hasGeometry) {
        log.debug('Serving non-spatial table', { schema, table })
      }

      // Build SQL pushdown options from ArcGIS query parameters
      const queryOpts = buildQueryOptions(reqQuery, {
        idColumn: id,
        geomColumn: geom,
        tableSrid: srid,
        maxLimit
      })

      // Fast path for returnCountOnly=true (only when all provided filters were pushed down)
      if (queryOpts.returnCountOnly && (!reqQuery.geometry || queryOpts.filtersApplied.geometry)) {
        log.info('Processing count request', {
          table: fullTable,
          where: reqQuery.where,
          hasGeometry: Boolean(reqQuery.geometry)
        })
        const count = await db.data.getCount(fullTable, queryOpts.whereSql, queryOpts.params)
        return callback(null, {
          type: 'FeatureCollection',
          features: [],
          count,
          filtersApplied: { all: true }
        })
      }

      // Service/layer metadata requests (e.g. /FeatureServer or /FeatureServer/0 without /query)
      // only need a single sample row for Koop to infer field types and geometryType, paired with
      // the full table extent from PostGIS.
      const reqPath = (req && (req.path || req.originalUrl)) || ''
      const isQueryEndpoint = reqParams.method === 'query' || /\/query(\?|$)/i.test(reqPath)

      const isMetadataOnly = !isQueryEndpoint &&
        !reqQuery.where &&
        !reqQuery.objectIds &&
        !reqQuery.geometry &&
        reqQuery.resultRecordCount === undefined &&
        reqQuery.resultOffset === undefined

      const effectiveLimit = isMetadataOnly ? 1 : queryOpts.limit

      log.info('Processing feature request', {
        table: fullTable,
        layer: reqParams.layer,
        method: isQueryEndpoint ? 'query' : (reqParams.method || 'metadata'),
        where: reqQuery.where,
        outFields: reqQuery.outFields,
        hasGeometry: Boolean(reqQuery.geometry),
        returnExceededLimitFeatures: queryOpts.returnExceededLimitFeatures,
        limit: effectiveLimit,
        offset: queryOpts.offset
      })

      // Single-pass overflow abort for AGOL tile queries (returnExceededLimitFeatures=false)
      const abortOnExceedLimit = !isMetadataOnly &&
        !queryOpts.returnExceededLimitFeatures &&
        queryOpts.filtersApplied.limit &&
        queryOpts.offset === 0

      // Fetch one extra row when limit pushdown is active so we can accurately report exceededTransferLimit
      const sqlLimit = (!isMetadataOnly && queryOpts.filtersApplied.limit && !abortOnExceedLimit)
        ? effectiveLimit + 1
        : effectiveLimit

      const [geojson, extent] = await Promise.all([
        db.data.createGeoJson(
          id,
          geom,
          srid,
          fullTable,
          sqlLimit,
          queryOpts.offset,
          {
            whereSql: queryOpts.whereSql,
            orderBySql: queryOpts.orderBySql,
            params: queryOpts.params,
            outFields: isMetadataOnly ? null : queryOpts.outFields,
            returnGeometry: hasGeometry && (isMetadataOnly ? true : queryOpts.returnGeometry),
            abortOnExceedLimit
          }
        ),
        (isMetadataOnly && hasGeometry) ? db.data.getExtent(schema, table, geom, srid) : Promise.resolve(null)
      ])

      if (!geojson || typeof geojson !== 'object' || !geojson.type || !geojson.features) {
        log.warn('Unexpected result from createGeoJson', { schema, table, result: typeof geojson })
        return callback(null, {
          type: 'FeatureCollection',
          features: [],
          metadata: {
            title: schema,
            name: fullTable,
            description: 'no-data',
            geometryType: null
          }
        })
      }

      let exceededTransferLimit = Boolean(geojson._exceededTransferLimit)
      delete geojson._exceededTransferLimit
      if (!isMetadataOnly && queryOpts.filtersApplied.limit && geojson.features.length > effectiveLimit) {
        exceededTransferLimit = true
        geojson.features = geojson.features.slice(0, effectiveLimit)
      }

      geojson.description = 'PG Koop Feature Service'
      geojson.filtersApplied = queryOpts.filtersApplied
      if (!geojson.metadata) {
        geojson.metadata = {
          title: schema,
          name: fullTable,
          description: 'This feature layer generated with Koop PostGIS Provider (koop-provider-pg), for more information visit https://github.com/doneill/koop-provider-pg',
          idField: id,
          maxRecordCount: maxLimit,
          exceededTransferLimit
        }
        if (hasGeometry) {
          geojson.metadata.geometryType = _.get(geojson, 'features[0].geometry.type')
        }
        if (extent) {
          geojson.metadata.extent = extent
        }
      }

      callback(null, geojson)
    } catch (error) {
      if (error instanceof ValidationError || error instanceof DataNotFoundError) {
        log.warn('Request validation failed', {
          errorType: error.name,
          message: error.message,
          details: error.details
        })
        return callback(error)
      }

      const dbError = new DatabaseError(
        'Failed to retrieve data from PostGIS',
        error,
        { schema, table, id }
      )

      log.error('Database operation failed', error, {
        schema,
        table,
        id,
        originalError: error.message
      })
      callback(dbError)
    }
  }
}

module.exports = Model

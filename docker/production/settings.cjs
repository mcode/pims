const { BACKEND_PORT } = require('./backend/env.json');

module.exports = {
  frontendPort: Number(process.env.PORT || 5050),
  backendPort: Number(process.env.BACKEND_PORT || BACKEND_PORT.default),
};

require('dotenv').config();
const express = require('express');
const cors = require('cors');
const compression = require('compression');
const path = require('path');
const http = require('http');
const socketIo = require('socket.io');
const jwt = require('jsonwebtoken');
const { router: authRoutes, JWT_SECRET } = require('./routes/auth');
const productRoutes = require('./routes/products');
const messageRoutes = require('./routes/messages');
const commentRoutes = require('./routes/comments');
const likeRoutes = require('./routes/likes');
const db = require('./db');

// Import middleware
const {
  apiLimiter,
  authLimiter,
  uploadLimiter,
  securityHeaders,
  corsOptions,
  sanitizeInput
} = require('./middleware/security');

const {
  errorHandler,
  notFoundHandler,
  requestLogger,
  healthCheck,
  logger
} = require('./middleware/errorHandler');

const app = express();
const server = http.createServer(app);
const io = socketIo(server, {
  cors: corsOptions
});
const PORT = process.env.PORT || 3000;

// Trust proxy for rate limiting behind reverse proxy
app.set('trust proxy', 1);

// Security middleware
app.use(securityHeaders);

// Compression middleware
app.use(compression({
  level: 6,
  threshold: 1024
}));

// CORS middleware
app.use(cors(corsOptions));

// Request logging
app.use(requestLogger);

// General rate limiting
app.use('/api', apiLimiter);

// Body parsing middleware
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true, limit: '10mb' }));

// Input sanitization
app.use(sanitizeInput);

// Static file serving with caching
app.use(express.static(path.join(__dirname, 'public'), {
  maxAge: '1d',
  etag: true
}));

// three.js r128 and its classic (non-module) loaders, served same-origin for the CSP
app.use('/vendor/three', express.static(path.join(__dirname, 'node_modules', 'three'), {
  maxAge: '7d',
  index: false
}));

// Serve uploaded files with caching
app.use('/uploads', express.static(path.resolve(process.env.UPLOAD_PATH || path.join(__dirname, 'uploads')), {
  maxAge: '7d',
  etag: true
}));

// Health check endpoint
app.get('/health', healthCheck);

// API Routes with specific rate limiting
// Strict limits only where brute force or storage abuse matters, not on browsing.
app.use(['/api/auth/login', '/api/auth/signup'], authLimiter);
app.post('/api/products/upload', uploadLimiter);
app.use('/api/auth', authRoutes);
app.use('/api/products', productRoutes);
app.use('/api/messages', messageRoutes);
app.use('/api/comments', commentRoutes);
app.use('/api/likes', likeRoutes);


// Serve the main HTML file
app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// Socket.io for real-time messaging: the sender comes from the JWT, never from the client payload.
io.use((socket, next) => {
  try {
    socket.user = jwt.verify(socket.handshake.auth?.token || '', JWT_SECRET);
    next();
  } catch {
    next(new Error('Authentication required'));
  }
});

io.on('connection', (socket) => {
  const senderId = socket.user.id;
  socket.join(String(senderId));

  socket.on('sendMessage', (data = {}) => {
    const receiverId = parseInt(data.receiverId, 10);
    const text = typeof data.text === 'string' ? data.text.trim() : '';
    if (!receiverId || !text || text.length > 1000) return;
    // Save to DB
    db.run('INSERT INTO messages (sender_id, receiver_id, text) VALUES (?, ?, ?)', [senderId, receiverId, text], function(err) {
      if (err) {
        console.error('Error saving message:', err);
        return;
      }
      const message = { id: this.lastID, sender_id: senderId, receiver_id: receiverId, text, sent_at: new Date() };
      io.to(String(receiverId)).emit('receiveMessage', message);
      io.to(String(senderId)).emit('receiveMessage', message);
    });
  });

});

// Error handling middleware (must be last)
app.use(notFoundHandler);
app.use(errorHandler);

// Graceful shutdown
const gracefulShutdown = (signal) => {
  logger.info(`Received ${signal}, shutting down gracefully...`);

  server.close(() => {
    logger.info('HTTP server closed');
    db.close((err) => {
      if (err) {
        logger.error('Error closing database:', err);
        process.exit(1);
      }
      logger.info('Database connection closed');
      process.exit(0);
    });
  });

  // Force close after 10 seconds
  setTimeout(() => {
    logger.error('Could not close connections in time, forcefully shutting down');
    process.exit(1);
  }, 10000);
};

// Handle shutdown signals
process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.on('SIGINT', () => gracefulShutdown('SIGINT'));

// Handle uncaught exceptions
process.on('uncaughtException', (err) => {
  logger.error('Uncaught Exception:', err);
  process.exit(1);
});

process.on('unhandledRejection', (reason, promise) => {
  logger.error('Unhandled Rejection at:', promise, 'reason:', reason);
  process.exit(1);
});

if (require.main === module) {
  server.listen(PORT, () => {
    logger.info(`Server running on port ${PORT} in ${process.env.NODE_ENV || 'development'} mode`);
  });
}

// Vercel and the tests import the app instead of starting the server.
module.exports = app;
module.exports.server = server;

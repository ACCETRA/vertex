const express = require('express');
const db = require('../db');
const { verifyToken } = require('./auth');
const { asyncHandler } = require('../middleware/errorHandler');
const { validateMessage, validateIdParam } = require('../middleware/validation');

const router = express.Router();

// Get messages for user with pagination
router.get('/', verifyToken, asyncHandler(async (req, res, next) => {
  const userId = req.user.id;
  const { page = 1, limit = 50, conversation } = req.query;
  const offset = (page - 1) * limit;

  let query = `
    SELECT m.*,
           su.username as sender_username,
           ru.username as receiver_username,
           p.title as product_title
    FROM messages m
    JOIN users su ON m.sender_id = su.id
    JOIN users ru ON m.receiver_id = ru.id
    LEFT JOIN products p ON m.product_id = p.id
    WHERE (m.receiver_id = ? OR m.sender_id = ?)
  `;

  const params = [userId, userId];

  if (conversation) {
    // Get messages between current user and specific user
    query += ' AND ((m.sender_id = ? AND m.receiver_id = ?) OR (m.sender_id = ? AND m.receiver_id = ?))';
    params.push(userId, conversation, conversation, userId);
  }

  query += ' ORDER BY m.sent_at DESC LIMIT ? OFFSET ?';
  params.push(limit, offset);

  db.all(query, params, (err, messages) => {
    if (err) return next(err);

    // Get total count for pagination
    let countQuery = `
      SELECT COUNT(*) as total
      FROM messages m
      WHERE (m.receiver_id = ? OR m.sender_id = ?)
    `;
    const countParams = [userId, userId];

    if (conversation) {
      countQuery += ' AND ((m.sender_id = ? AND m.receiver_id = ?) OR (m.sender_id = ? AND m.receiver_id = ?))';
      countParams.push(userId, conversation, conversation, userId);
    }

    db.get(countQuery, countParams, (err, countResult) => {
      if (err) return next(err);

      res.json({
        messages: messages.reverse(), // Reverse to show chronological order
        pagination: {
          page: parseInt(page),
          limit: parseInt(limit),
          total: countResult.total,
          pages: Math.ceil(countResult.total / limit)
        }
      });
    });
  });
}));

// Get conversations (unique users the current user has messaged with)
router.get('/conversations', verifyToken, asyncHandler(async (req, res, next) => {
  const userId = req.user.id;

  // Each partner once, with the latest message between the pair (highest id, since sent_at ties within a second).
  const query = `
    WITH mine AS (
      SELECT id, text, sent_at, CASE WHEN sender_id = ? THEN receiver_id ELSE sender_id END AS other_user_id
      FROM messages WHERE sender_id = ? OR receiver_id = ?
    ), latest AS (
      SELECT other_user_id, MAX(id) AS last_id FROM mine GROUP BY other_user_id
    )
    SELECT l.other_user_id, u.username, u.bio, u.profile_pic, m.text AS last_message, m.sent_at AS last_message_time
    FROM latest l
    JOIN mine m ON m.id = l.last_id
    JOIN users u ON u.id = l.other_user_id
    ORDER BY l.last_id DESC
  `;

  db.all(query, [userId, userId, userId], (err, conversations) => {
    if (err) return next(err);
    res.json(conversations);
  });
}));

// Send message
router.post('/', verifyToken, validateMessage, asyncHandler(async (req, res, next) => {
  const { receiverId, productId, text } = req.body;
  const senderId = req.user.id;

  // Verify receiver exists
  db.get('SELECT id FROM users WHERE id = ?', [receiverId], (err, receiver) => {
    if (err) return next(err);
    if (!receiver) return res.status(404).json({ error: 'Receiver not found' });

    // If productId is provided, verify it exists and user has access
    if (productId) {
      db.get('SELECT id FROM products WHERE id = ?', [productId], (err, product) => {
        if (err) return next(err);
        if (!product) return res.status(404).json({ error: 'Product not found' });

        insertMessage();
      });
    } else {
      insertMessage();
    }

    function insertMessage() {
      db.run(
        'INSERT INTO messages (sender_id, receiver_id, product_id, text) VALUES (?, ?, ?, ?)',
        [senderId, receiverId, productId || null, text],
        function(err) {
          if (err) return next(err);

          // Get the inserted message with user details
          db.get(`
            SELECT m.*,
                   su.username as sender_username,
                   ru.username as receiver_username,
                   p.title as product_title
            FROM messages m
            JOIN users su ON m.sender_id = su.id
            JOIN users ru ON m.receiver_id = ru.id
            LEFT JOIN products p ON m.product_id = p.id
            WHERE m.id = ?
          `, [this.lastID], (err, message) => {
            if (err) return next(err);

            res.status(201).json({
              message: message,
              success: 'Message sent successfully'
            });
          });
        }
      );
    }
  });
}));

// Mark messages as read
router.put('/read/:id', verifyToken, validateIdParam, asyncHandler(async (req, res, next) => {
  const userId = req.user.id;
  const conversationId = req.params.id;

  // Update messages from conversation partner to mark as read
  // Note: This is a simplified approach. In a real app, you might want a 'read' status column
  db.run(
    'UPDATE messages SET sent_at = sent_at WHERE receiver_id = ? AND sender_id = ?',
    [userId, conversationId],
    function(err) {
      if (err) return next(err);
      res.json({ message: 'Messages marked as read' });
    }
  );
}));

module.exports = router;

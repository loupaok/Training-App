import express from 'express';
import { pool } from '../index.js';

const router = express.Router();

// Get all coaches
router.get('/', async (req, res) => {
  try {
    const connection = await pool.getConnection();
    const [coaches] = await connection.query(
      "SELECT id, full_name, email, profile_photo FROM users WHERE role = 'coach'"
    );
    connection.release();
    res.json(coaches);
  } catch (error) {
    res.status(500).json({ message: 'Server error' });
  }
});

// Get coach profile
router.get('/:id', async (req, res) => {
  try {
    const connection = await pool.getConnection();
    const [coaches] = await connection.query(
      "SELECT id, full_name, email, profile_photo, bio, specializations FROM users WHERE id = ? AND role = 'coach'",
      [req.params.id]
    );
    connection.release();

    if (coaches.length === 0) {
      return res.status(404).json({ message: 'Coach not found' });
    }

    res.json(coaches[0]);
  } catch (error) {
    res.status(500).json({ message: 'Server error' });
  }
});

export default router;

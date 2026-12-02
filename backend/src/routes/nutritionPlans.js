import express from 'express';
import { body, validationResult } from 'express-validator';
import { pool } from '../index.js';
import { isPostgres } from '../database/pool.js';
import { authorizeRole } from '../middleware/auth.js';
import { logActivity } from '../lib/client-activity-log.js';
import { summarizeNutritionChanges } from '../lib/plan-activity.js';

const router = express.Router();

async function coachHasClient(connection, coachId, clientId) {
  const [rows] = await connection.query(
    'SELECT id FROM coach_clients WHERE coach_id = ? AND client_id = ?',
    [coachId, clientId]
  );
  return rows.length > 0;
}

async function coachOwnsPlan(connection, coachId, planId) {
  const [rows] = await connection.query(
    'SELECT id FROM nutrition_plans WHERE id = ? AND coach_id = ?',
    [planId, coachId]
  );
  return rows.length > 0;
}


export async function ensureNutritionPlanBuilderSchema(connection) {
  if (isPostgres) return;
  // Minimal definition here (also created fully in templates.js's ensureTemplatesSchema) —
  // both are idempotent, needed here only so the template_id LEFT JOIN below never 404s
  // on a table that hasn't been touched by the templates routes yet.
  await connection.query(`
    CREATE TABLE IF NOT EXISTS nutrition_templates (
      id INT AUTO_INCREMENT PRIMARY KEY,
      coach_id INT NOT NULL,
      title VARCHAR(150) NOT NULL,
      description TEXT,
      goal ENUM('fat_loss', 'muscle_gain', 'toning', 'maintenance'),
      daily_calories INT UNSIGNED,
      protein_g DECIMAL(6,1),
      carbs_g DECIMAL(6,1),
      fat_g DECIMAL(6,1),
      is_active TINYINT(1) NOT NULL DEFAULT 1,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      FOREIGN KEY (coach_id) REFERENCES users(id) ON DELETE CASCADE
    )
  `);

  try {
    await connection.query('ALTER TABLE nutrition_plans ADD COLUMN template_id INT NULL');
  } catch (error) {
    if (error.code !== 'ER_DUP_FIELDNAME') throw error;
  }

  await connection.query(`
    CREATE TABLE IF NOT EXISTS nutrition_plan_meals (
      id INT AUTO_INCREMENT PRIMARY KEY,
      nutrition_plan_id INT NOT NULL,
      day_of_week TINYINT NOT NULL DEFAULT 1,
      meal_type ENUM('breakfast', 'lunch', 'snack', 'dinner', 'other') NOT NULL DEFAULT 'other',
      title VARCHAR(255),
      notes TEXT,
      sort_order INT DEFAULT 0,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      FOREIGN KEY (nutrition_plan_id) REFERENCES nutrition_plans(id) ON DELETE CASCADE,
      INDEX idx_nutrition_plan_id (nutrition_plan_id)
    )
  `);

  // Widened so a template meal tagged pre/post-workout can still be copied into a
  // client's plan without the ENUM rejecting the value.
  await connection.query(
    "ALTER TABLE nutrition_plan_meals MODIFY meal_type ENUM('breakfast', 'lunch', 'snack', 'dinner', 'pre_workout', 'post_workout', 'other') NOT NULL DEFAULT 'other'"
  );

  await connection.query(`
    CREATE TABLE IF NOT EXISTS nutrition_plan_foods (
      id INT AUTO_INCREMENT PRIMARY KEY,
      meal_id INT NOT NULL,
      food_id INT NULL,
      food_name VARCHAR(255) NOT NULL,
      quantity VARCHAR(100),
      calories INT,
      protein_g DECIMAL(6,1),
      carbs_g DECIMAL(6,1),
      fat_g DECIMAL(6,1),
      sort_order INT DEFAULT 0,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      FOREIGN KEY (meal_id) REFERENCES nutrition_plan_meals(id) ON DELETE CASCADE,
      INDEX idx_meal_id (meal_id)
    )
  `);

  await connection.query('ALTER TABLE nutrition_plan_foods ADD COLUMN IF NOT EXISTS food_id INT NULL AFTER meal_id');
}

async function getFullNutritionPlan(connection, clientId) {
  await ensureNutritionPlanBuilderSchema(connection);

  const [plans] = await connection.query(
    `SELECT np.*, t.title AS template_title
     FROM nutrition_plans np
     LEFT JOIN nutrition_templates t ON t.id = np.template_id
     WHERE np.client_id = ? AND np.status = 'active'
     ORDER BY np.updated_at DESC, np.created_at DESC
     LIMIT 1`,
    [clientId]
  );

  if (!plans.length) return null;

  const plan = plans[0];
  const [meals] = await connection.query(
    'SELECT * FROM nutrition_plan_meals WHERE nutrition_plan_id = ? ORDER BY sort_order, id',
    [plan.id]
  );

  let foods = [];
  if (meals.length) {
    [foods] = await connection.query(
      `SELECT nutrition_plan_foods.*, foods.image_url AS food_image
       FROM nutrition_plan_foods
       LEFT JOIN foods ON foods.id = nutrition_plan_foods.food_id
       WHERE nutrition_plan_foods.meal_id IN (?)
       ORDER BY nutrition_plan_foods.sort_order, nutrition_plan_foods.id`,
      [meals.map((meal) => meal.id)]
    );
  }

  return {
    ...plan,
    meals: meals.map((meal) => ({
      ...meal,
      foods: foods.filter((food) => food.meal_id === meal.id),
    })),
  };
}

router.get('/:clientId/full', authorizeRole(['coach', 'admin']), async (req, res) => {
  try {
    const connection = await pool.getConnection();
    const plan = await getFullNutritionPlan(connection, req.params.clientId);
    connection.release();
    res.json(plan || { meals: [] });
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Server error' });
  }
});

// Inserts a plan's meals + foods from the nested shape the builder UI produces.
// Shared by the /full PUT below and the template-assign endpoint in clients.js.
export async function insertNutritionPlanMeals(connection, planId, meals) {
  for (const [mealIndex, meal] of meals.entries()) {
    const foods = Array.isArray(meal.foods) ? meal.foods : [];
    const hasContent = meal.title || meal.notes || foods.length;
    if (!hasContent) continue;

    const [mealResult] = await connection.query(
      `INSERT INTO nutrition_plan_meals (nutrition_plan_id, day_of_week, meal_type, title, notes, sort_order)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [planId, Number(meal.dayOfWeek ?? meal.day_of_week ?? 1), meal.mealType || meal.meal_type || 'other', meal.title || null, meal.notes || null, mealIndex]
    );

    for (const [foodIndex, food] of foods.entries()) {
      const foodName = food.foodName || food.food_name;
      if (!foodName) continue;
      await connection.query(
        `INSERT INTO nutrition_plan_foods
          (meal_id, food_id, food_name, quantity, calories, protein_g, carbs_g, fat_g, sort_order)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [mealResult.insertId, food.foodId || food.food_id || null, foodName, food.quantity || null, food.calories || null, food.proteinG || food.protein_g || null, food.carbsG || food.carbs_g || null, food.fatG || food.fat_g || null, foodIndex]
      );
    }
  }
}

router.put('/:clientId/full', authorizeRole(['coach', 'admin']), async (req, res) => {
  const connection = await pool.getConnection();

  try {
    await ensureNutritionPlanBuilderSchema(connection);
    await connection.beginTransaction();

    const clientId = Number(req.params.clientId);
    const {
      title = '????????? ?????????',
      description = '',
      dailyCalories = null,
      proteinG = null,
      carbsG = null,
      fatG = null,
      notes = '',
      startDate = null,
      endDate = null,
      meals = [],
      createNew = false,
    } = req.body;

    const coachId = req.user.id;
    const previousPlan = await getFullNutritionPlan(connection, clientId);
    const [existing] = await connection.query(
      "SELECT id FROM nutrition_plans WHERE client_id = ? AND status = 'active' ORDER BY updated_at DESC, created_at DESC LIMIT 1",
      [clientId]
    );

    // "Create New Plan" archives the previously-active plan instead of overwriting it in
    // place, so it stays visible in plan history rather than being silently replaced.
    if (createNew && existing[0]?.id) {
      await connection.query("UPDATE nutrition_plans SET status = 'archived' WHERE id = ?", [existing[0].id]);
    }

    let planId = createNew ? null : existing[0]?.id;
    if (planId) {
      // Deliberately doesn't touch template_id here — a normal edit-and-save of an
      // already-assigned plan must keep its "based on" reference.
      await connection.query(
        `UPDATE nutrition_plans
         SET coach_id = ?, title = ?, description = ?, daily_calories = ?, protein_g = ?, carbs_g = ?, fat_g = ?, notes = ?, start_date = ?, end_date = ?, status = 'active'
         WHERE id = ?`,
        [coachId, title, description || null, dailyCalories || null, proteinG || null, carbsG || null, fatG || null, notes || null, startDate || null, endDate || null, planId]
      );
      await connection.query('DELETE FROM nutrition_plan_meals WHERE nutrition_plan_id = ?', [planId]);
    } else {
      const [result] = await connection.query(
        `INSERT INTO nutrition_plans
          (coach_id, client_id, template_id, title, description, daily_calories, protein_g, carbs_g, fat_g, notes, is_template, status, start_date, end_date)
         VALUES (?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, 0, 'active', ?, ?)`,
        [coachId, clientId, title, description || null, dailyCalories || null, proteinG || null, carbsG || null, fatG || null, notes || null, startDate || null, endDate || null]
      );
      planId = result.insertId;
    }

    await insertNutritionPlanMeals(connection, planId, meals);

    const activity = summarizeNutritionChanges(createNew ? null : previousPlan, { title, dailyCalories, proteinG, carbsG, fatG, notes, meals });
    await logActivity(connection, {
      clientId,
      category: 'plan',
      type: createNew || !previousPlan ? 'nutrition.created' : 'nutrition.changed',
      actor: 'coach',
      actorUserId: coachId,
      title: activity.title,
      detail: activity.detail,
      ref: { kind: 'plan', id: planId },
      meta: { planType: 'nutrition' },
    });

    await connection.commit();
    try {
      const { notifyUser } = await import('./clients.js');
      await notifyUser(connection, clientId, {
        clientId,
        type: 'nutrition_plan_updated',
        title: 'Το πρόγραμμα διατροφής σου ενημερώθηκε',
        body: `Ο coach έκανε αλλαγές στο πρόγραμμα «${title}».`,
        linkUrl: '/client-nutrition',
      });
    } catch (notificationError) {
      console.error('Nutrition plan notification failed:', notificationError);
    }
    const plan = await getFullNutritionPlan(connection, clientId);
    connection.release();
    res.json({ message: 'Nutrition plan saved', plan });
  } catch (error) {
    await connection.rollback();
    connection.release();
    console.error(error);
    res.status(500).json({ message: 'Server error' });
  }
});

// GET /nutrition-plans/:clientId — all plans for a client
router.get('/:clientId', authorizeRole(['coach', 'admin']), async (req, res) => {
  try {
    const connection = await pool.getConnection();

    if (req.user.role === 'coach' && !(await coachHasClient(connection, req.user.id, req.params.clientId))) {
      connection.release();
      return res.status(403).json({ message: 'Access denied' });
    }

    const [rows] = await connection.query(
      `SELECT np.*, u.full_name AS coach_name
       FROM nutrition_plans np
       LEFT JOIN users u ON u.id = np.coach_id
       WHERE np.client_id = ? OR (np.is_template = 1 AND np.coach_id = ?)
       ORDER BY np.created_at DESC`,
      [req.params.clientId, req.user.id]
    );

    connection.release();
    res.json(rows);
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Server error' });
  }
});

// POST /nutrition-plans — create a new plan
router.post('/', authorizeRole(['coach', 'admin']), [
  body('title').notEmpty().withMessage('Title required'),
  body('clientId').optional().isInt(),
  body('dailyCalories').optional().isInt({ min: 0 }),
  body('status').optional().isIn(['draft', 'active', 'completed', 'archived'])
], async (req, res) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    return res.status(400).json({ errors: errors.array() });
  }

  const {
    clientId, title, description,
    dailyCalories, proteinG, carbsG, fatG,
    notes, isTemplate, status, startDate, endDate
  } = req.body;

  try {
    const connection = await pool.getConnection();

    if (clientId && req.user.role === 'coach' && !(await coachHasClient(connection, req.user.id, clientId))) {
      connection.release();
      return res.status(403).json({ message: 'Access denied' });
    }

    const coachId = req.user.role === 'coach' ? req.user.id : (req.body.coachId || null);

    const [result] = await connection.query(
      `INSERT INTO nutrition_plans
         (coach_id, client_id, title, description, daily_calories,
          protein_g, carbs_g, fat_g, notes, is_template, status, start_date, end_date)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [coachId, clientId || null, title, description || null,
       dailyCalories || null, proteinG || null, carbsG || null, fatG || null,
       notes || null, isTemplate ? 1 : 0, status || 'draft',
       startDate || null, endDate || null]
    );

    connection.release();
    res.status(201).json({ message: 'Nutrition plan created', id: result.insertId });
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Server error' });
  }
});

// PUT /nutrition-plans/:id — update plan
router.put('/:id', authorizeRole(['coach', 'admin']), [
  body('status').optional().isIn(['draft', 'active', 'completed', 'archived']),
  body('dailyCalories').optional().isInt({ min: 0 })
], async (req, res) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    return res.status(400).json({ errors: errors.array() });
  }

  try {
    const connection = await pool.getConnection();

    if (req.user.role === 'coach' && !(await coachOwnsPlan(connection, req.user.id, req.params.id))) {
      connection.release();
      return res.status(403).json({ message: 'Access denied' });
    }

    const [rows] = await connection.query('SELECT id FROM nutrition_plans WHERE id = ?', [req.params.id]);
    if (rows.length === 0) {
      connection.release();
      return res.status(404).json({ message: 'Nutrition plan not found' });
    }

    const {
      title, description, dailyCalories, proteinG, carbsG, fatG,
      notes, isTemplate, status, startDate, endDate, clientId
    } = req.body;

    const updates = [];
    const values = [];

    if (title)                     { updates.push('title = ?');           values.push(title); }
    if (description !== undefined) { updates.push('description = ?');     values.push(description); }
    if (dailyCalories !== undefined){ updates.push('daily_calories = ?'); values.push(dailyCalories); }
    if (proteinG !== undefined)    { updates.push('protein_g = ?');       values.push(proteinG); }
    if (carbsG !== undefined)      { updates.push('carbs_g = ?');         values.push(carbsG); }
    if (fatG !== undefined)        { updates.push('fat_g = ?');           values.push(fatG); }
    if (notes !== undefined)       { updates.push('notes = ?');           values.push(notes); }
    if (isTemplate !== undefined)  { updates.push('is_template = ?');     values.push(isTemplate ? 1 : 0); }
    if (status)                    { updates.push('status = ?');          values.push(status); }
    if (startDate !== undefined)   { updates.push('start_date = ?');      values.push(startDate); }
    if (endDate !== undefined)     { updates.push('end_date = ?');        values.push(endDate); }
    if (clientId !== undefined)    { updates.push('client_id = ?');       values.push(clientId); }

    if (updates.length === 0) {
      connection.release();
      return res.status(400).json({ message: 'No fields to update' });
    }

    values.push(req.params.id);
    await connection.query(`UPDATE nutrition_plans SET ${updates.join(', ')} WHERE id = ?`, values);

    connection.release();
    res.json({ message: 'Nutrition plan updated successfully' });
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Server error' });
  }
});

// DELETE /nutrition-plans/:id
router.delete('/:id', authorizeRole(['coach', 'admin']), async (req, res) => {
  try {
    const connection = await pool.getConnection();

    if (req.user.role === 'coach' && !(await coachOwnsPlan(connection, req.user.id, req.params.id))) {
      connection.release();
      return res.status(403).json({ message: 'Access denied' });
    }

    const [rows] = await connection.query('SELECT id FROM nutrition_plans WHERE id = ?', [req.params.id]);
    if (rows.length === 0) {
      connection.release();
      return res.status(404).json({ message: 'Nutrition plan not found' });
    }

    await connection.query('DELETE FROM nutrition_plans WHERE id = ?', [req.params.id]);

    connection.release();
    res.json({ message: 'Nutrition plan deleted successfully' });
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Server error' });
  }
});

export default router;

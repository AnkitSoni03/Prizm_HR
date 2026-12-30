'use strict';

// History of every manual edit to an employee's leave balance (Employee popup
// → Leaves tab): before / after values, who, when, optional reason. Names are
// copied in so an entry still reads correctly after a rename or removal.
module.exports = {
  async up(queryInterface, Sequelize) {
    const days = { type: Sequelize.DECIMAL(7, 2), allowNull: false };
    const ref = (model, onDelete, allowNull) => ({
      type: Sequelize.BIGINT,
      allowNull,
      references: { model, key: 'id' },
      onUpdate: 'CASCADE',
      onDelete,
    });
    const now = { allowNull: false, type: Sequelize.DATE, defaultValue: Sequelize.literal('CURRENT_TIMESTAMP') };

    await queryInterface.sequelize.transaction(async (transaction) => {
      await queryInterface.createTable(
        'leave_balance_logs',
        {
          id: { allowNull: false, autoIncrement: true, primaryKey: true, type: Sequelize.BIGINT },
          company_id: ref('companies', 'CASCADE', false),
          employee_id: ref('employees', 'CASCADE', false),
          leave_type_id: ref('leave_types', 'RESTRICT', false),
          leave_type_name: { type: Sequelize.STRING, allowNull: false },
          // Plain reference (no FK): the balance row may be removed later.
          leave_balance_id: { type: Sequelize.BIGINT, allowNull: false },
          year: { type: Sequelize.INTEGER, allowNull: false },
          month: { type: Sequelize.INTEGER, allowNull: true },
          period_start: { type: Sequelize.DATEONLY, allowNull: true },
          period_end: { type: Sequelize.DATEONLY, allowNull: true },
          previous_allotted: days,
          new_allotted: days,
          previous_used: days,
          new_used: days,
          previous_balance: days,
          new_balance: days,
          actor_user_id: ref('users', 'RESTRICT', false),
          actor_name: { type: Sequelize.STRING, allowNull: true },
          actor_email: { type: Sequelize.STRING, allowNull: true },
          actor_role: { type: Sequelize.STRING, allowNull: true },
          reason: { type: Sequelize.STRING(500), allowNull: true },
          created_at: now,
          updated_at: now,
          deleted_at: { allowNull: true, type: Sequelize.DATE },
        },
        { transaction }
      );
      await queryInterface.addIndex('leave_balance_logs', ['company_id', 'employee_id', 'id'], {
        name: 'leave_balance_logs_company_employee_idx',
        transaction,
      });

      // The database itself refuses to change a saved entry.
      await queryInterface.sequelize.query(
        `CREATE FUNCTION leave_balance_logs_no_update() RETURNS trigger AS $$
         BEGIN
           RAISE EXCEPTION 'leave_balance_logs entries cannot be changed';
         END;
         $$ LANGUAGE plpgsql`,
        { transaction }
      );
      await queryInterface.sequelize.query(
        `CREATE TRIGGER leave_balance_logs_no_update BEFORE UPDATE ON leave_balance_logs
         FOR EACH ROW EXECUTE PROCEDURE leave_balance_logs_no_update()`,
        { transaction }
      );
    });
  },

  async down(queryInterface) {
    await queryInterface.dropTable('leave_balance_logs');
    await queryInterface.sequelize.query('DROP FUNCTION IF EXISTS leave_balance_logs_no_update()');
  },
};

'use strict';

const { Model } = require('sequelize');
const { applyTenantScope } = require('./hooks/tenant-scope');

// One row per manual leave-balance edit. Insert-only: see the hooks below and
// the no-update trigger in migration 20261230090000.
module.exports = (sequelize, DataTypes) => {
  class LeaveBalanceLog extends Model {
    static associate(models) {
      LeaveBalanceLog.belongsTo(models.Company, { foreignKey: 'companyId', as: 'company' });
      LeaveBalanceLog.belongsTo(models.Employee, { foreignKey: 'employeeId', as: 'employee' });
      LeaveBalanceLog.belongsTo(models.LeaveType, { foreignKey: 'leaveTypeId', as: 'leaveType' });
      LeaveBalanceLog.belongsTo(models.User, { foreignKey: 'actorUserId', as: 'actorUser' });
    }
  }

  const days = { type: DataTypes.DECIMAL(7, 2), allowNull: false };

  LeaveBalanceLog.init(
    {
      companyId: { type: DataTypes.BIGINT, allowNull: false },
      employeeId: { type: DataTypes.BIGINT, allowNull: false },
      leaveTypeId: { type: DataTypes.BIGINT, allowNull: false },
      leaveTypeName: { type: DataTypes.STRING, allowNull: false },
      leaveBalanceId: { type: DataTypes.BIGINT, allowNull: false },
      year: { type: DataTypes.INTEGER, allowNull: false },
      month: { type: DataTypes.INTEGER, allowNull: true },
      periodStart: { type: DataTypes.DATEONLY, allowNull: true },
      periodEnd: { type: DataTypes.DATEONLY, allowNull: true },
      previousAllotted: { ...days },
      newAllotted: { ...days },
      previousUsed: { ...days },
      newUsed: { ...days },
      previousBalance: { ...days },
      newBalance: { ...days },
      actorUserId: { type: DataTypes.BIGINT, allowNull: false },
      actorName: { type: DataTypes.STRING, allowNull: true },
      actorEmail: { type: DataTypes.STRING, allowNull: true },
      actorRole: { type: DataTypes.STRING, allowNull: true },
      reason: { type: DataTypes.STRING(500), allowNull: true },
    },
    {
      sequelize,
      modelName: 'LeaveBalanceLog',
      tableName: 'leave_balance_logs',
      underscored: true,
      paranoid: true,
    }
  );

  applyTenantScope(LeaveBalanceLog);

  const refuse = () => {
    throw new Error('Leave balance history cannot be changed or deleted');
  };
  for (const hook of ['beforeUpdate', 'beforeDestroy', 'beforeBulkUpdate', 'beforeBulkDestroy']) {
    LeaveBalanceLog.addHook(hook, refuse);
  }

  return LeaveBalanceLog;
};

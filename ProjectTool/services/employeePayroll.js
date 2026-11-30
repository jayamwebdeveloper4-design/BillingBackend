const MINUTES_PER_WORK_DAY = 8 * 60;

const parseMonthlySalaryPaise = (salary) => {
  if (salary === null || salary === undefined) return null;
  const salaryText = String(salary).trim().replace(/[₹,\s]/g, '');
  if (!/^\d+(?:\.\d{1,2})?$/.test(salaryText)) return null;

  const salaryPaise = Math.round(Number(salaryText) * 100);
  return Number.isSafeInteger(salaryPaise) ? salaryPaise : null;
};

const toUtcDateKey = (value) => {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  return date.toISOString().slice(0, 10);
};

/**
 * Fetches distinct UTC YYYY-MM-DD holiday dates from the project DB within [startDate, endDate).
 */
const getHolidayDateKeys = async (db, startDate, endDate) => {
  const startKey = toUtcDateKey(startDate);
  const endKey = toUtcDateKey(endDate);
  const holidays = await db.collection('holidays')
    .find(
      {
        $or: [
          { holidayDate: { $gte: startDate, $lt: endDate } },
          { holidayDate: { $gte: startKey, $lt: endKey } },
        ],
      },
      { projection: { holidayDate: 1 } },
    )
    .maxTimeMS(5000)
    .toArray();

  return new Set(
    holidays
      .map((holiday) => toUtcDateKey(holiday.holidayDate))
      .filter(Boolean),
  );
};

/**
 * Counts working days in a month by excluding Sundays and non-Sunday holidays.
 */
const countWorkingDaysInMonth = (year, month, holidayDateKeys = new Set()) => {
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  let workingDays = 0;

  for (let day = 1; day <= daysInMonth; day += 1) {
    const date = new Date(Date.UTC(year, month - 1, day));
    if (date.getUTCDay() === 0) continue;
    if (holidayDateKeys.has(date.toISOString().slice(0, 10))) continue;
    workingDays += 1;
  }

  return workingDays;
};

const getStandardMonthMinutes = (year, month, holidayDateKeys) =>
  countWorkingDaysInMonth(year, month, holidayDateKeys) * MINUTES_PER_WORK_DAY;

const calculateProratedSalaryPaise = (monthlySalaryPaise, totalMinutes, standardMonthMinutes) => {
  if (!Number.isFinite(standardMonthMinutes) || standardMonthMinutes <= 0) return 0;
  return Math.round((monthlySalaryPaise * totalMinutes) / standardMonthMinutes);
};

module.exports = {
  parseMonthlySalaryPaise,
  getHolidayDateKeys,
  countWorkingDaysInMonth,
  getStandardMonthMinutes,
  calculateProratedSalaryPaise,
};

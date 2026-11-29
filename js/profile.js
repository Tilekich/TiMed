// Legacy local verifier: compatibility with the original HTML, not secure authentication.
import { uid } from './utils.js';

export const ROLES = [
  { id: 'student', label: 'Студент', hint: 'Учёба, общежитие, дедлайны', icon: 'graduation' },
  { id: 'parent', label: 'Родитель', hint: 'Забочусь о близких', icon: 'heart' },
  { id: 'athlete', label: 'Спортсмен', hint: 'Тренировки и восстановление', icon: 'activity' },
  { id: 'office', label: 'Офисный сотрудник', hint: 'Работа и ритм города', icon: 'briefcase' }
];

export const GOALS = [
  { id: 'remember', label: 'Не забывать принимать', hint: 'Расписание и напоминания', icon: 'alarm' },
  { id: 'expiry', label: 'Следить за сроками', hint: 'Предупреждения заранее', icon: 'calendar' },
  { id: 'places', label: 'Знать, где что лежит', hint: 'Порядок в каждом месте', icon: 'pin' },
  { id: 'family', label: 'Учитывать семейные запасы', hint: 'Только локально на этом устройстве', icon: 'users' }
];

export const roleById = (id) => ROLES.find((role) => role.id === id) || null;
export const goalById = (id) => GOALS.find((goal) => goal.id === id) || null;

export function firstName(name) {
  const clean = String(name || '').trim();
  return clean ? clean.split(/\s+/)[0] : 'друг';
}

export function initials(name) {
  const words = String(name || '').trim().split(/\s+/).filter(Boolean);
  return words.length ? words.slice(0, 2).map((word) => word.charAt(0).toUpperCase()).join('') : 'T';
}

export function hashPassword(value) {
  let hash = 2166136261;
  for (const char of String(value)) {
    hash ^= char.charCodeAt(0);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(36);
}

export function findLocalProfile(users, email) {
  const target = String(email).trim().toLowerCase();
  return users.find((user) => user.email.toLowerCase() === target) || null;
}

export function createLocalProfile(state, { name, email, password, guest = false }, normalizeUser, makePlaces) {
  const user = normalizeUser({
    id: uid(), name: name || (guest ? 'Гость' : 'Пользователь'),
    email: email || `guest-${uid().slice(0, 6)}@timed.local`,
    pass: hashPassword(password || uid()), guest, role: null, goal: null,
    onboarded: false, createdAt: new Date().toISOString(),
    meds: [], reminders: [], places: makePlaces(), purchases: [], intakes: []
  });
  state.users.push(user);
  return user;
}

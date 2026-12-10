import { weekStartDay } from '@renaissance/core';
import type { NewWeek, WeekStartDay } from '@renaissance/core';
import type { TFunction } from 'i18next';

/** The browser's locale; its region decides the first day of the week (F46). */
export function browserLocale(): string {
  return typeof navigator === 'undefined' ? 'en' : navigator.language;
}

export function browserWeekStart(locale: string = browserLocale()): WeekStartDay {
  return weekStartDay(locale);
}

/**
 * The locale dates are written in: the browser's own when it speaks the app's language (so an
 * American reads "Nov 24" and a Briton "24 Nov"). Otherwise English follows the browser's week:
 * American order with a Sunday week, day-first everywhere else. Other languages use their own.
 */
export function dateLocale(language: string, locale: string = browserLocale()): string {
  if (locale.split('-')[0] === language) return locale;
  if (language === 'en') return weekStartDay(locale) === 0 ? 'en-US' : 'en-GB';
  return language;
}

/** "This week", "Last week", or "Week of 24 Nov" (with the year when it is not this year's). */
export function weekHeading(
  week: NewWeek,
  t: TFunction,
  language: string,
  now: Date,
  locale?: string,
): string {
  if (week.label === 'thisWeek') return t('newInLibrary.thisWeek');
  if (week.label === 'lastWeek') return t('newInLibrary.lastWeek');
  const date = week.start.toLocaleDateString(dateLocale(language, locale), {
    day: 'numeric',
    month: 'short',
    ...(week.start.getFullYear() === now.getFullYear() ? {} : { year: 'numeric' }),
  });
  return t('newInLibrary.weekOf', { date });
}

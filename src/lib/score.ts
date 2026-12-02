// Courts Illustrated score, out of 100.
export const WEIGHTS = { courts: 40, years: 25, certs: 10, content: 15, reviews: 10 } as const;

type Stats = { courts: number; years: number; certs: string[]; articles: number; videos: number; reviews?: unknown[] };

export function score(b: Stats) {
  const parts = {
    courts: Math.min(b.courts / 400, 1) * WEIGHTS.courts,           // full at 400+ courts
    years: Math.min(b.years / 25, 1) * WEIGHTS.years,                // full at 25+ years
    certs: Math.min(b.certs.length / 2, 1) * WEIGHTS.certs,          // 5 each, max 2
    content: Math.min((b.articles + b.videos / 4) / 15, 1) * WEIGHTS.content, // 4 videos = 1 article
    reviews: Math.min((b.reviews?.length ?? 0) / 10, 1) * WEIGHTS.reviews, // 1 each, full at 10 reviews that name them
  };
  const total = Math.round(parts.courts + parts.years + parts.certs + parts.content + parts.reviews);
  return { total, parts };
}

export const initials = (n: string) => n.split(' ').map((w) => w[0]).join('');

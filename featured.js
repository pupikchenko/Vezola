// api/featured.js — Serverless Function Vercel (Node.js)
// Récupère des hôtels réels via LiteAPI dans plusieurs villes différentes,
// filtre ceux avec un fort taux de miles, et renvoie un tirage aléatoire
// (3 hôtels phares + 1 hôtel pour le bandeau Hero).

export default async function handler(req, res) {
  const API_KEY = process.env.LITEAPI_KEY;
  if (!API_KEY) {
    return res.status(500).json({ error: "Variable LITEAPI_KEY manquante sur Vercel." });
  }

  const BASE_URL = "https://api.liteapi.travel/v3.0";
  const headers = {
    "X-API-Key": API_KEY,
    "Content-Type": "application/json",
    accept: "application/json"
  };

  // Pool de villes européennes & internationales
  const CITY_POOL = [
    { city: "Paris", country: "FR" },
    { city: "Nice", country: "FR" },
    { city: "Rome", country: "IT" },
    { city: "Milan", country: "IT" },
    { city: "London", country: "GB" },
    { city: "Madrid", country: "ES" },
    { city: "Barcelona", country: "ES" },
    { city: "Dubai", country: "AE" }
  ];

  // Sélection aléatoire de 4 villes distinctes à chaque appel
  const shuffledCities = CITY_POOL.sort(() => Math.random() - 0.5).slice(0, 4);

  // Dates de référence : dans ~45 jours, séjour de 5 nuits (aligné avec la promesse Hero)
  const checkinDate = new Date(Date.now() + 45 * 86400000);
  const checkoutDate = new Date(Date.now() + 50 * 86400000);
  const fmtDate = (d) => d.toISOString().split("T")[0];
  const checkin = fmtDate(checkinDate);
  const checkout = fmtDate(checkoutDate);

  const STRIPE_FEE_RATE = 0.02;
  const MILES_BUDGET_SHARE = 0.60;
  const COST_PER_MILE_EUR = 0.012;

  try {
    const cityResults = await Promise.all(
      shuffledCities.map(async ({ city, country }) => {
        try {
          const hRes = await fetch(
            `${BASE_URL}/data/hotels?countryCode=${encodeURIComponent(country)}&cityName=${encodeURIComponent(city)}&limit=8`,
            { headers }
          );
          const hJson = await hRes.json();
          const hotels = hJson.data || [];
          if (!hotels.length) return null;

          const rRes = await fetch(`${BASE_URL}/hotels/rates`, {
            method: "POST",
            headers,
            body: JSON.stringify({
              hotelIds: hotels.map((h) => h.id),
              checkin,
              checkout,
              currency: "EUR",
              guestNationality: "FR",
              occupancies: [{ adults: 2 }]
            })
          });
          const rJson = await rRes.json();
          const rates = rJson.data || [];

          const scored = rates
            .map((r) => {
              const meta = hotels.find((h) => h.id === r.hotelId);
              const offer = r.roomTypes?.[0]?.rates?.[0]?.retailRate;
              const roomName = r.roomTypes?.[0]?.rates?.[0]?.name || "Chambre Standard";
              if (!meta || !offer) return null;

              const net = offer.total?.[0]?.amount ?? null;
              const pub = offer.suggestedSellingPrice?.[0]?.amount ?? null;
              const photo = meta.main_photo || meta.thumbnail || null;
              if (!net || !pub || pub <= 0 || !photo) return null;

              const grossMargin = pub - net;
              const marginPct = (grossMargin / pub) * 100;
              const netAfterFees = grossMargin - pub * STRIPE_FEE_RATE;
              const milesBudget = netAfterFees > 0 ? netAfterFees * MILES_BUDGET_SHARE : 0;
              const potentialMiles = Math.floor(milesBudget / COST_PER_MILE_EUR / 10) * 10;

              if (potentialMiles <= 0 || marginPct < 4.0) return null;

              const rawDesc = meta.hotelDescription || "";
              const cleanDesc = rawDesc.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim().slice(0, 320);

              return {
                id: String(meta.id),
                name: meta.name,
                city: meta.city || city,
                country,
                address: meta.address || "",
                stars: meta.starRating || 4,
                rating: meta.rating || 8.9,
                roomName,
                description: cleanDesc,
                photo,
                latitude: meta.latitude || null,
                longitude: meta.longitude || null,
                pricePerNight: Number((pub / 5).toFixed(2)),
                totalPrice: Number(pub.toFixed(2)),
                potentialMiles,
                marginPct: Number(marginPct.toFixed(1)),
                checkin,
                checkout,
                nights: 5,
                isLive: true
              };
            })
            .filter(Boolean)
            // On garde les plus généreux en miles dans cette ville
            .sort((a, b) => b.potentialMiles - a.potentialMiles);

          return scored.length ? scored[0] : null;
        } catch {
          return null;
        }
      })
    );

    const picks = cityResults
      .filter(Boolean)
      .sort((a, b) => b.potentialMiles - a.potentialMiles);

    // Cache court (5 min) pour garder un effet random dynamique sans saturer le quota Sandbox
    res.setHeader("Cache-Control", "s-maxage=300, stale-while-revalidate=600");
    return res.status(200).json({
      checkin,
      checkout,
      hero: picks[0] || null,
      featured: picks.slice(0, 3)
    });
  } catch (err) {
    return res.status(500).json({ error: "Erreur LiteAPI featured", details: err.message });
  }
}

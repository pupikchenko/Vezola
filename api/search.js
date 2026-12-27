export default async function handler(req, res) {
  const {
    city = "Paris",
    country = "FR",
    checkin = "2027-02-12",
    checkout = "2027-02-17",
    adults = "2",
    limit = "50"
  } = req.query;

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

  try {
    const safeLimit = Math.min(Math.max(Number(limit) || 50, 10), 60);
    const hotelsRes = await fetch(
      `${BASE_URL}/data/hotels?countryCode=${encodeURIComponent(country)}&cityName=${encodeURIComponent(city)}&limit=${safeLimit}`,
      { headers }
    );
    const hotelsJson = await hotelsRes.json();
    const hotels = hotelsJson.data || [];
    if (!hotels.length) return res.status(200).json({ hotels: [] });

    const ratesRes = await fetch(`${BASE_URL}/hotels/rates`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        hotelIds: hotels.map((h) => h.id),
        checkin,
        checkout,
        currency: "EUR",
        guestNationality: "FR",
        occupancies: [{ adults: Number(adults) || 2 }]
      })
    });
    const ratesJson = await ratesRes.json();
    const rates = ratesJson.data || [];

    const STRIPE_FEE_RATE = 0.02;
    const MILES_BUDGET_SHARE = 0.60;
    const COST_PER_MILE_EUR = 0.012;

    const results = rates
      .map((r) => {
        const meta = hotels.find((h) => h.id === r.hotelId);
        const offer = r.roomTypes?.[0]?.rates?.[0]?.retailRate;
        const roomName = r.roomTypes?.[0]?.rates?.[0]?.name || "Chambre Standard";
        if (!meta || !offer) return null;

        const net = offer.total?.[0]?.amount ?? null;
        const pub = offer.suggestedSellingPrice?.[0]?.amount ?? null;
        if (!net || !pub || pub <= 0) return null;

        const grossMargin = pub - net;
        const marginPct = (grossMargin / pub) * 100;
        const netAfterFees = grossMargin - pub * STRIPE_FEE_RATE;
        const milesBudget = netAfterFees > 0 ? netAfterFees * MILES_BUDGET_SHARE : 0;
        const potentialMiles = Math.floor(milesBudget / COST_PER_MILE_EUR / 10) * 10;

        // Nettoyer le HTML éventuel dans la description
        const rawDesc = meta.hotelDescription || "";
        const cleanDesc = rawDesc.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim().slice(0, 420);

        return {
          id: meta.id,
          name: meta.name,
          city: meta.city || city,
          address: meta.address || "",
          stars: meta.starRating || 4,
          rating: meta.rating || null,
          description: cleanDesc,
          roomName,
          photo: meta.main_photo || meta.thumbnail || null,
          latitude: meta.latitude || null,
          longitude: meta.longitude || null,
          publicPrice: Number(pub.toFixed(2)),
          marginPct: Number(marginPct.toFixed(1)),
          potentialMiles,
          profitable: netAfterFees > 0 && marginPct >= 4.0
        };
      })
      .filter(Boolean)
      .sort((a, b) => b.potentialMiles - a.potentialMiles);

    res.setHeader("Cache-Control", "s-maxage=60, stale-while-revalidate=120");
    return res.status(200).json({ city, checkin, checkout, total: results.length, hotels: results });
  } catch (err) {
    return res.status(500).json({ error: "Erreur LiteAPI", details: err.message });
  }
}

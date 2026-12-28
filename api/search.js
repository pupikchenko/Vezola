export default async function handler(req, res) {
  const {
    city = "Paris",
    country = "FR",
    checkin = "2027-02-12",
    checkout = "2027-02-17",
    adults = "2",
    limit = "10",
    offset = "0"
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
    const pageLimit = Math.min(Math.max(Number(limit) || 10, 1), 100);
    const curOffset = Math.max(Number(offset) || 0, 0);

    // 1) Catalogue paginé (on demande un peu plus que pageLimit pour compenser les hôtels sans tarif)
    const fetchLimit = Math.min(pageLimit * 3, 150);
    const url =
      `${BASE_URL}/data/hotels?countryCode=${encodeURIComponent(country)}` +
      `&cityName=${encodeURIComponent(city)}&limit=${fetchLimit}&offset=${curOffset}`;

    const hotelsRes = await fetch(url, { headers });
    const hotelsJson = await hotelsRes.json();
    const rawCatalog = Array.isArray(hotelsJson.data) ? hotelsJson.data : [];

    if (!rawCatalog.length) {
      return res.status(200).json({
        city, checkin, checkout,
        total: 0, nextOffset: curOffset, hasMore: false, hotels: []
      });
    }

    // 2) Tarifs sur ce lot
    const ratesRes = await fetch(`${BASE_URL}/hotels/rates`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        hotelIds: rawCatalog.map((h) => h.id),
        checkin,
        checkout,
        currency: "EUR",
        guestNationality: country || "FR",
        occupancies: [{ adults: Number(adults) || 2 }]
      })
    });
    const ratesJson = await ratesRes.json();
    const rates = Array.isArray(ratesJson.data) ? ratesJson.data : [];
    const ratesMap = new Map(rates.map((r) => [r.hotelId, r]));

    const STRIPE_FEE_RATE = 0.02;
    const MILES_BUDGET_SHARE = 0.60;
    const COST_PER_MILE_EUR = 0.012;

    const results = [];
    for (const meta of rawCatalog) {
      const r = ratesMap.get(meta.id);
      const offer = r?.roomTypes?.[0]?.rates?.[0]?.retailRate;
      const roomName = r?.roomTypes?.[0]?.rates?.[0]?.name || "Chambre Standard";
      const net = offer?.total?.[0]?.amount ?? null;
      const pub = offer?.suggestedSellingPrice?.[0]?.amount ?? null;
      if (!net || !pub || pub <= 0) continue;

      const grossMargin = pub - net;
      const marginPct = (grossMargin / pub) * 100;
      const netAfterFees = grossMargin - pub * STRIPE_FEE_RATE;
      const milesBudget = netAfterFees > 0 ? netAfterFees * MILES_BUDGET_SHARE : 0;
      const potentialMiles = Math.floor(milesBudget / COST_PER_MILE_EUR / 10) * 10;

      const rawDesc = meta.hotelDescription || "";
      const cleanDesc = rawDesc.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim().slice(0, 420);

      results.push({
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
      });
    }

    results.sort((a, b) => b.potentialMiles - a.potentialMiles);
    const pageHotels = results.slice(0, pageLimit);

    // Si LiteAPI renvoie un total catalogue dans meta/pagination, utilise-le ; sinon estimation prudente
    const apiTotal =
      typeof hotelsJson.total === "number" ? hotelsJson.total :
      typeof hotelsJson.meta?.total === "number" ? hotelsJson.meta.total : null;

    const hasMore = rawCatalog.length >= fetchLimit;
    const nextOffset = curOffset + rawCatalog.length;
    const total = apiTotal ?? (hasMore ? nextOffset + pageHotels.length : curOffset + pageHotels.length);

    res.setHeader("Cache-Control", "s-maxage=60, stale-while-revalidate=120");
    return res.status(200).json({
      city,
      checkin,
      checkout,
      total,
      nextOffset,
      hasMore,
      hotels: pageHotels
    });
  } catch (err) {
    return res.status(500).json({ error: "Erreur LiteAPI", details: err.message });
  }
}
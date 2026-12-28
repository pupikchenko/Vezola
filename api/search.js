export default async function handler(req, res) {
  const {
    city = "Paris",
    country = "FR",
    checkin = "2027-02-12",
    checkout = "2027-02-17",
    adults = "2",
    limit = "200",
    offset = "0",
    all = "true"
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

  const chunkArray = (arr, size) => {
    const out = [];
    for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
    return out;
  };

  try {
    // 1) Récupérer le catalogue de la ville (paginé si all=true, avec garde-fou)
    const pageLimit = Math.min(Math.max(Number(limit) || 200, 10), 500);
    const startOffset = Math.max(Number(offset) || 0, 0);
    const fetchAll = String(all) !== "false";

    const hotelsMap = new Map();
    let curOffset = startOffset;
    const maxPages = fetchAll ? 15 : 1;

    for (let page = 0; page < maxPages; page++) {
      const url =
        `${BASE_URL}/data/hotels?countryCode=${encodeURIComponent(country)}` +
        `&cityName=${encodeURIComponent(city)}&limit=${pageLimit}&offset=${curOffset}`;
      const hotelsRes = await fetch(url, { headers });
      if (!hotelsRes.ok) break;
      const hotelsJson = await hotelsRes.json();
      const batch = Array.isArray(hotelsJson.data) ? hotelsJson.data : [];
      if (!batch.length) break;

      let added = 0;
      for (const h of batch) {
        if (h && h.id && !hotelsMap.has(h.id)) {
          hotelsMap.set(h.id, h);
          added++;
        }
      }

      if (batch.length < pageLimit || added === 0) break;
      curOffset += batch.length;
    }

    const hotels = Array.from(hotelsMap.values());
    if (!hotels.length) {
      return res.status(200).json({ city, checkin, checkout, total: 0, hotels: [] });
    }

    // 2) Récupérer les tarifs par lots (chunks) pour éviter les refus / troncatures
    const hotelIds = hotels.map((h) => h.id);
    const idChunks = chunkArray(hotelIds, 150);
    const ratesByHotelId = new Map();

    const CONCURRENCY = 4;
    for (let i = 0; i < idChunks.length; i += CONCURRENCY) {
      const slice = idChunks.slice(i, i + CONCURRENCY);
      const responses = await Promise.all(
        slice.map(async (ids) => {
          const r = await fetch(`${BASE_URL}/hotels/rates`, {
            method: "POST",
            headers,
            body: JSON.stringify({
              hotelIds: ids,
              checkin,
              checkout,
              currency: "EUR",
              guestNationality: country || "FR",
              occupancies: [{ adults: Number(adults) || 2 }]
            })
          });
          if (!r.ok) return [];
          const json = await r.json();
          return Array.isArray(json.data) ? json.data : [];
        })
      );
      for (const list of responses) {
        for (const item of list) {
          if (item && item.hotelId) ratesByHotelId.set(item.hotelId, item);
        }
      }
    }

    const STRIPE_FEE_RATE = 0.02;
    const MILES_BUDGET_SHARE = 0.60;
    const COST_PER_MILE_EUR = 0.012;

    const results = [];
    for (const meta of hotels) {
      const r = ratesByHotelId.get(meta.id);
      const offer = r?.roomTypes?.[0]?.rates?.[0]?.retailRate;
      const roomName = r?.roomTypes?.[0]?.rates?.[0]?.name || "Chambre Standard";

      const net = offer?.total?.[0]?.amount ?? null;
      const pub = offer?.suggestedSellingPrice?.[0]?.amount ?? null;

      // Si tu veux garder uniquement les hôtels avec tarif dispo, garde ce bloc ;
      // sinon tu peux passer pub=null et potentialMiles=0 pour afficher tout le catalogue.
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

    res.setHeader("Cache-Control", "s-maxage=60, stale-while-revalidate=120");
    return res.status(200).json({
      city,
      checkin,
      checkout,
      catalogTotal: hotels.length,
      total: results.length,
      hotels: results
    });
  } catch (err) {
    return res.status(500).json({ error: "Erreur LiteAPI", details: err.message });
  }
}
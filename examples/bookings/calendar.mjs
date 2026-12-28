// A mocked booking system for a small gym, with synthetic bookings. Nothing here touches the network.

const BOOKINGS = {
  "BK-2041": { id: "bkg_syn_D9d34a", class: "yoga", member: "Ines", hours_until_start: 52 },
  "BK-2058": { id: "bkg_syn_72ca9d", class: "spin", member: "Tomasz", hours_until_start: 30 },
  "BK-2075": { id: "bkg_syn_D8cc3c", class: "boxing", member: "Aiko", hours_until_start: 96 },
  "BK-2092": { id: "bkg_syn_9596c0", class: "pilates", member: "Dele", hours_until_start: 3 },
  "BK-2109": { id: "bkg_syn_Bdddef", class: "swimming", member: "Marta", hours_until_start: 71 },
  "BK-2126": { id: "bkg_syn_45895b", class: "climbing", member: "Ravi", hours_until_start: 28 },
  "BK-2143": { id: "bkg_syn_B614ff", class: "rowing", member: "Lena", hours_until_start: 11 },
  "BK-2160": { id: "bkg_syn_45e78b", class: "dance", member: "Omar", hours_until_start: 144 },
  "BK-2177": { id: "bkg_syn_3d6379", class: "karate", member: "Sofia", hours_until_start: 49 },
  "BK-2194": { id: "bkg_syn_E32f22", class: "stretching", member: "Liam", hours_until_start: 200 },
  "BK-2211": { id: "bkg_syn_C177ed", class: "running", member: "Noor", hours_until_start: 36 },
  "BK-2228": { id: "bkg_syn_A9a07c", class: "cycling", member: "Pavel", hours_until_start: 80 },
  "BK-2245": { id: "bkg_syn_59a83a", class: "tennis", member: "Greta", hours_until_start: 18 },
  "BK-2262": { id: "bkg_syn_201168", class: "squash", member: "Kofi", hours_until_start: 61 },
  "BK-2279": { id: "bkg_syn_961f82", class: "judo", member: "Mei", hours_until_start: 120 },
  "BK-2296": { id: "bkg_syn_Ccb0ea", class: "fencing", member: "Hugo", hours_until_start: 27 },
  "BK-2313": { id: "bkg_syn_C9fc4d", class: "barre", member: "Zara", hours_until_start: 90 },
  "BK-2330": { id: "bkg_syn_8d61e1", class: "gymnastics", member: "Ivan", hours_until_start: 6 },
  "BK-2347": { id: "bkg_syn_9aaa94", class: "aqua", member: "Beth", hours_until_start: 168 },
  "BK-2364": { id: "bkg_syn_C4da58", class: "trampoline", member: "Samir", hours_until_start: 44 },
  "BK-2381": { id: "bkg_syn_D29fab", class: "weights", member: "Clara", hours_until_start: 33 },
  "BK-2398": { id: "bkg_syn_965a42", class: "circuits", member: "Jonas", hours_until_start: 77 },
  "BK-2415": { id: "bkg_syn_Beff50", class: "walking", member: "Amina", hours_until_start: 15 },
  "BK-2432": { id: "bkg_syn_B0989f", class: "hiking", member: "Piotr", hours_until_start: 240 },
  "BK-2449": { id: "bkg_syn_117f34", class: "badminton", member: "Yuki", hours_until_start: 58 },
  "BK-2466": { id: "bkg_syn_Eb873a", class: "skating", member: "Nora", hours_until_start: 25 },
  "BK-2483": { id: "bkg_syn_A4df7e", class: "golf", member: "Emil", hours_until_start: 101 },
  "BK-2500": { id: "bkg_syn_C07109", class: "archery", member: "Leila", hours_until_start: 39 },
  "BK-2517": { id: "bkg_syn_665a52", class: "surfing", member: "Tom", hours_until_start: 8 },
  "BK-2534": { id: "bkg_syn_Acd527", class: "sailing", member: "Freya", hours_until_start: 132 },
  "BK-2551": { id: "bkg_syn_5c6968", class: "football", member: "Musa", hours_until_start: 47 },
  "BK-2568": { id: "bkg_syn_Df0391", class: "handball", member: "Ana", hours_until_start: 66 },
  "BK-2585": { id: "bkg_syn_5348fb", class: "hockey", member: "Finn", hours_until_start: 21 },
  "BK-2602": { id: "bkg_syn_0a309e", class: "basketball", member: "Rosa", hours_until_start: 84 },
  "BK-2619": { id: "bkg_syn_403a2a", class: "volleyball", member: "Karim", hours_until_start: 35 },
  "BK-2636": { id: "bkg_syn_B11128", class: "wrestling", member: "Olga", hours_until_start: 110 },
  "BK-2653": { id: "bkg_syn_0cab6b", class: "cricket", member: "Dan", hours_until_start: 4 },
  "BK-2670": { id: "bkg_syn_660e8c", class: "darts", member: "Eva", hours_until_start: 55 },
  "BK-2687": { id: "bkg_syn_Ce4791", class: "bowling", member: "Luis", hours_until_start: 29 },
  "BK-2704": { id: "bkg_syn_1cbd62", class: "chess", member: "Hana", hours_until_start: 160 },
};

export function bookingsFind({ reference }) {
  const booking = BOOKINGS[reference];
  if (!booking) return { error: "No booking with that reference" };
  return { booking: { reference, ...booking, can_cancel: booking.hours_until_start >= 24 } };
}

export const bookingsCancel = ({ booking_id }) =>
  Object.values(BOOKINGS).some(({ id }) => id === booking_id) ? { cancelled: true } : { error: "No booking with that ID" };

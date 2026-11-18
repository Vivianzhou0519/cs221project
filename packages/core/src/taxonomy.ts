/**
 * Fixed category taxonomy (SPEC §4.1). Leaf ids are dotted paths: <dept>.<group>.<leaf>.
 * Deliberately excludes alcohol, tobacco/vape, weapons and medical/pharma (SPEC §10).
 * `keywords` feed the offline stub normalizer and help the LLM disambiguate.
 */
export interface Category {
  id: string;
  label: string;
  keywords: string[];
}

export const TAXONOMY: readonly Category[] = [
  // home
  { id: "home.furniture.desk", label: "Desks (incl. standing desks)", keywords: ["desk", "standing desk", "sit-stand", "workstation"] },
  { id: "home.furniture.chair", label: "Chairs (office, desk, dining)", keywords: ["chair", "office chair", "ergonomic chair", "stool"] },
  { id: "home.furniture.bed", label: "Beds, frames and mattresses", keywords: ["bed", "mattress", "bed frame", "futon"] },
  { id: "home.furniture.storage", label: "Shelves, dressers and storage", keywords: ["shelf", "bookshelf", "dresser", "storage", "drawer", "organizer"] },
  { id: "home.kitchen.cookware", label: "Pots, pans and cookware", keywords: ["pan", "pot", "skillet", "cookware", "knife set", "cutting board"] },
  { id: "home.kitchen.appliance", label: "Small kitchen appliances", keywords: ["air fryer", "blender", "kettle", "rice cooker", "coffee maker", "microwave", "toaster", "espresso machine"] },
  { id: "home.decor.lighting", label: "Lamps and lighting", keywords: ["lamp", "light", "led strip", "bulb", "desk lamp"] },
  { id: "home.bedding.linens", label: "Bedding, sheets and towels", keywords: ["sheets", "duvet", "comforter", "pillow", "towel", "blanket"] },
  { id: "home.decor.plants", label: "Plants and planters", keywords: ["plant", "planter", "succulent", "pot plant"] },
  // household
  { id: "household.essentials.paper", label: "Paper goods (toilet paper, paper towels)", keywords: ["toilet paper", "paper towel", "tissues", "napkins"] },
  { id: "household.essentials.cleaning", label: "Cleaning supplies", keywords: ["detergent", "cleaner", "dish soap", "sponges", "trash bags", "cleaning"] },
  { id: "household.essentials.toiletries", label: "Toiletries (soap, toothpaste, shampoo)", keywords: ["toothpaste", "shampoo", "body wash", "soap", "deodorant", "razor"] },
  // electronics
  { id: "electronics.audio.headphones", label: "Headphones and earbuds", keywords: ["headphones", "earbuds", "noise cancelling", "noise-cancelling", "airpods", "anc"] },
  { id: "electronics.audio.speaker", label: "Speakers", keywords: ["speaker", "bluetooth speaker", "soundbar"] },
  { id: "electronics.computer.laptop", label: "Laptops and tablets", keywords: ["laptop", "notebook computer", "tablet", "ipad", "chromebook", "macbook"] },
  { id: "electronics.computer.monitor", label: "Monitors", keywords: ["monitor", "display", "screen", "4k monitor"] },
  { id: "electronics.computer.peripherals", label: "Keyboards, mice and peripherals", keywords: ["keyboard", "mouse", "webcam", "usb hub", "dock", "mechanical keyboard", "trackpad"] },
  { id: "electronics.power.charging", label: "Chargers, cables and power banks", keywords: ["charger", "power bank", "cable", "usb-c", "battery pack", "charging"] },
  { id: "electronics.phone.accessories", label: "Phone cases and accessories", keywords: ["phone case", "screen protector", "phone mount", "magsafe"] },
  { id: "electronics.smarthome.devices", label: "Smart home devices", keywords: ["smart plug", "smart bulb", "thermostat", "security camera", "smart speaker", "router", "wifi"] },
  // food
  { id: "food.grocery.coffee", label: "Coffee beans and grounds", keywords: ["coffee", "coffee beans", "espresso beans", "cold brew"] },
  { id: "food.grocery.tea", label: "Tea", keywords: ["tea", "matcha", "loose leaf"] },
  { id: "food.grocery.snacks", label: "Snacks", keywords: ["snacks", "chips", "granola bars", "protein bars", "nuts", "trail mix"] },
  { id: "food.grocery.pantry", label: "Pantry staples in bulk (rice, pasta, oil)", keywords: ["rice", "pasta", "olive oil", "flour", "oats", "bulk", "pantry"] },
  { id: "food.grocery.produce", label: "Fresh produce boxes", keywords: ["produce", "fruit", "vegetables", "farm box", "csa"] },
  { id: "food.beverage.nonalcoholic", label: "Non-alcoholic drinks (sparkling water, soda)", keywords: ["sparkling water", "soda", "seltzer", "kombucha", "juice", "energy drink"] },
  { id: "food.delivery.meal", label: "Shared meal or food delivery to one place", keywords: ["boba", "pizza", "catering", "meal delivery", "group order", "takeout"] },
  // apparel
  { id: "apparel.outerwear.jacket", label: "Jackets and coats", keywords: ["jacket", "coat", "puffer", "rain jacket", "fleece"] },
  { id: "apparel.footwear.shoes", label: "Shoes and sneakers", keywords: ["shoes", "sneakers", "boots", "running shoes"] },
  { id: "apparel.basics.tops", label: "T-shirts, hoodies and basics", keywords: ["t-shirt", "tee", "hoodie", "sweatshirt", "socks", "basics"] },
  { id: "apparel.accessories.bags", label: "Backpacks and bags", keywords: ["backpack", "bag", "tote", "duffel", "laptop bag"] },
  // sports & outdoors
  { id: "sports.cycling.bikes", label: "Bikes and e-bikes", keywords: ["bike", "bicycle", "e-bike", "ebike", "scooter"] },
  { id: "sports.cycling.accessories", label: "Bike locks, helmets and lights", keywords: ["bike lock", "helmet", "bike light", "u-lock"] },
  { id: "sports.fitness.equipment", label: "Fitness equipment", keywords: ["dumbbells", "yoga mat", "kettlebell", "resistance bands", "weights", "foam roller"] },
  { id: "sports.outdoor.camping", label: "Camping and hiking gear", keywords: ["tent", "sleeping bag", "camping", "hiking", "headlamp"] },
  // school
  { id: "school.books.textbooks", label: "Textbooks", keywords: ["textbook", "book", "course reader"] },
  { id: "school.supplies.stationery", label: "Notebooks, pens and stationery", keywords: ["notebook", "pens", "highlighters", "stationery", "planner"] },
  { id: "school.supplies.calculators", label: "Calculators", keywords: ["calculator", "graphing calculator", "ti-84"] },
  // personal care (cosmetic only — no medical)
  { id: "beauty.skincare.products", label: "Skincare (cleanser, moisturizer, sunscreen)", keywords: ["skincare", "moisturizer", "sunscreen", "cleanser", "serum"] },
  { id: "beauty.haircare.tools", label: "Hair dryers and styling tools", keywords: ["hair dryer", "straightener", "curling iron", "dyson airwrap"] },
  // travel & pets
  { id: "travel.luggage.suitcases", label: "Suitcases and luggage", keywords: ["suitcase", "luggage", "carry-on", "carry on"] },
  { id: "pets.food.food", label: "Pet food", keywords: ["dog food", "cat food", "pet food", "kibble"] },
  { id: "pets.supplies.supplies", label: "Pet supplies (litter, toys, beds)", keywords: ["cat litter", "litter", "dog bed", "leash", "pet toys"] },
];

/** Words that must never appear in category ids/labels and that cause a request to be declined. */
export const BANNED_TERMS = [
  "alcohol", "beer", "wine", "liquor", "vodka", "whiskey", "tequila", "hard seltzer",
  "tobacco", "cigarette", "cigar", "vape", "vaping", "nicotine", "juul",
  "weapon", "gun", "firearm", "ammo", "ammunition", "rifle", "pistol",
  "medical", "medicine", "medication", "prescription", "pharmacy", "drug", "insulin",
];

const byId = new Map(TAXONOMY.map((c) => [c.id, c]));

export function isLeaf(id: string): boolean {
  return byId.has(id);
}

export function getCategory(id: string): Category | undefined {
  return byId.get(id);
}

/** A valid mandate/filter category is a leaf or a prefix of one ("home", "home.furniture"). */
export function isValidCategoryPrefix(prefix: string): boolean {
  return TAXONOMY.some((c) => c.id === prefix || c.id.startsWith(prefix + "."));
}

/** Two-level branch, e.g. "home.furniture.desk" → "home.furniture". */
export function branchOf(id: string): string {
  return id.split(".").slice(0, 2).join(".");
}

/** True if `category` equals `prefix` or sits under it in the tree. */
export function isUnder(category: string, prefix: string): boolean {
  return category === prefix || category.startsWith(prefix + ".");
}

export function containsBannedTerm(text: string): string | null {
  const t = ` ${text.toLowerCase()} `;
  for (const term of BANNED_TERMS) {
    if (new RegExp(`[^a-z]${term.replace(/[-/\\^$*+?.()|[\]{}]/g, "\\$&")}s?[^a-z]`).test(t)) return term;
  }
  return null;
}

/** Compact listing for LLM prompts. */
export function taxonomyForPrompt(): string {
  return TAXONOMY.map((c) => `${c.id} — ${c.label}`).join("\n");
}

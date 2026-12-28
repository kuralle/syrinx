import { earlyKnowledge } from "@kuralle-syrinx/kuralle";

const EMBEDDING_MODEL = "@cf/baai/bge-small-en-v1.5";

const FACTS = [
  "Treatments and services: check-ups, cleanings, fillings and teeth whitening. All of them can be booked by phone or chat. For braces, implants and surgery we refer patients to a specialist.",
  "Opening hours: Monday to Friday, 8 in the morning to 6 in the evening. Closed on weekends and public holidays.",
  "Address: 14 Garden Street, on the corner with Mill Lane. The entrance is next to the bakery.",
  "Parking: free for patients behind the building, entrance on Mill Lane. Two spaces are reserved for wheelchair users.",
  "Public transport: tram line 6, stop Garden Street, two minutes on foot.",
  "Wheelchair access: there is a ramp at the front door and a lift to the treatment rooms.",
  "Price of a check-up: 45 dollars, with X-rays included. It takes 20 minutes.",
  "Price of a cleaning: 80 dollars. It takes 40 minutes.",
  "Price of a filling: from 120 dollars, depending on the size. It takes 45 minutes.",
  "Price of teeth whitening: 250 dollars. It takes one hour. We ask for a check-up in the last six months first.",
  "Insurance: we accept Delta Dental, Cigna and Aetna, and send the claim for the patient. Others pay and claim the money back.",
  "Payment: cards, cash and phone payments. For bills over 300 dollars we offer three monthly payments without interest.",
  "Cancelling: free until 24 hours before the visit. After that we charge 25 dollars.",
  "First visit: bring an ID, your insurance card and a list of medicines. Please come 10 minutes early to fill in a form.",
  "Children: we see children from the age of three. A parent stays in the room. The first check-up for a child is free.",
  "Nervous patients: tell us when you book. We plan more time, and you can stop the treatment at any moment by raising a hand.",
  "Dentists: Dr. Amara Silva does check-ups and fillings. Dr. Jonas Weber does whitening. Lena is our dental hygienist and does the cleanings.",
  "Emergencies: patients in pain get a visit on the same or the next working day. Outside opening hours, call the city's emergency dental line.",
];

interface Fact {
  readonly text: string;
  readonly vector: readonly number[];
}

let facts: Promise<readonly Fact[]> | undefined;

export function clinicKnowledge(ai: Ai) {
  const embed = async (text: string[]): Promise<number[][]> => {
    const response = await ai.run(EMBEDDING_MODEL, { text, pooling: "cls" });
    if (!("data" in response) || !response.data) throw new Error("Workers AI sent no embeddings");
    return response.data;
  };
  const loadFacts = async (): Promise<readonly Fact[]> => {
    const vectors = await embed(FACTS);
    return FACTS.map((text, index) => ({ text, vector: vectors[index] ?? [] }));
  };
  const allFacts = (): Promise<readonly Fact[]> => {
    facts ??= loadFacts().catch((error: unknown) => {
      facts = undefined;
      throw error;
    });
    return facts;
  };

  return earlyKnowledge({
    topK: 3,
    retriever: {
      async retrieve(query, { topK = 3 } = {}) {
        const [known, [question = []]] = await Promise.all([allFacts(), embed([query])]);
        return known
          .map(({ text, vector }) => ({ id: text, sourceId: "clinic", text, score: similarity(question, vector) }))
          .sort((a, b) => b.score - a.score)
          .slice(0, topK);
      },
    },
  });
}

function similarity(a: readonly number[], b: readonly number[]): number {
  return a.reduce((sum, value, index) => sum + value * (b[index] ?? 0), 0);
}

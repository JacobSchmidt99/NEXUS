import { BrainExplorer } from "../../components/Panel";

export default async function BrainPage({ searchParams }: { searchParams: Promise<{ note?: string }> }) {
  const { note } = await searchParams;
  return <BrainExplorer selected={typeof note === "string" ? note : undefined} />;
}

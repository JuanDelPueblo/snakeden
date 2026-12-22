import { useParams } from "wouter";
import { VmList } from "./vm-list.tsx";
import { VmPage } from "./vm-page.tsx";

export default function VmsScreen() {
  const { machine, name } = useParams<{ machine?: string; name?: string }>();
  return machine === undefined ? (
    <VmList />
  ) : (
    <VmPage key={`${machine}/${name}`} id={`${machine}/${name}`} />
  );
}

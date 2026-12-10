import Link from "next/link";
import { BrainObservatory } from "@/components/observatory/BrainObservatory";

export default function VisualizationPage() {
  return <><div style={{padding:"8px 12px",background:"#101925",color:"#eef4fa"}}><Link href="/" prefetch={false}>Return to essential console</Link></div><BrainObservatory /></>;
}

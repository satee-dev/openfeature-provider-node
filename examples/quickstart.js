// docs:start
import { OpenFeature } from "@openfeature/server-sdk";
import { SateeProvider } from "@satee/openfeature-provider";

await OpenFeature.setProviderAndWait(new SateeProvider());

const flags = OpenFeature.getClient();
const print = async () => console.log(`new-checkout: ${await flags.getBooleanValue("new-checkout", false)}`);
await print();
setInterval(print, 2000);
// docs:end

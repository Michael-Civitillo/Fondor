import { redirect } from "next/navigation";

/**
 * The guided setup used to live at this address. It is now the Setup page;
 * this keeps bookmarks and old links working.
 */
export default function OnboardingMoved() {
  redirect("/setup");
}

import { EyeOff } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { defineMessages, useT } from "@/i18n";
import { setHideData, useHideData } from "@/lib/hide-data";

const messages = defineMessages({
  en: {
    label: "Hide data",
    hint: "Blurs names, email addresses and the texts of conversations and tests, to show the app to others. Only in this browser.",
  },
  de: {
    label: "Daten verbergen",
    hint: "Verwischt Namen, E-Mail-Adressen und die Texte von Gesprächen und Tests, um die App anderen zu zeigen. Nur in diesem Browser.",
  },
});

/** The header's switch for "Hide data" (lib/hide-data.ts); PT Sky while it is on. */
export function HideDataButton() {
  const t = useT(messages);
  const hidden = useHideData();
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          type="button"
          variant={hidden ? "default" : "ghost"}
          size="sm"
          aria-pressed={hidden}
          onClick={() => setHideData(!hidden)}
        >
          <EyeOff />
          <span className="sr-only sm:not-sr-only">{t("label")}</span>
        </Button>
      </TooltipTrigger>
      <TooltipContent side="bottom" className="max-w-72">
        {t("hint")}
      </TooltipContent>
    </Tooltip>
  );
}

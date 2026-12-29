import type { DiffLayout } from "@t3tools/contracts/settings";
import { msg, useGT, useMessages, type Msg } from "gt-react-native";
import { Menu } from "../../../../components/ui/Menu";
import {
  CODE_FONT_SIZE_STEP,
  MAX_CODE_FONT_SIZE,
  MIN_CODE_FONT_SIZE,
} from "../../../../lib/appearancePreferences";
import { SettingsRow } from "../../components/SettingsRow";
import { SettingsSection } from "../../components/SettingsSection";
import { SettingsSwitchRow } from "../../components/SettingsSwitchRow";
import { useAppearancePreferences } from "../AppearancePreferencesProvider";
import {
  AppearancePreviewSeparator,
  CodeAppearancePreview,
} from "../components/AppearancePreviews";
import { FontSizeSliderRow } from "../components/FontSizeSliderRow";

const DIFF_LAYOUT_CHOICES: ReadonlyArray<{
  readonly id: DiffLayout;
  readonly label: string | Msg;
}> = [
  { id: "stacked", label: msg({ context: "diff layout" })`Stacked` },
  { id: "split", label: msg({ context: "diff layout" })`Split` },
];

export function CodeAppearanceSection() {
  const gt = useGT();
  const m = useMessages();
  const { isReady, appearance, setCodeFontSize, setCodeWordBreak, setDiffLayout } =
    useAppearancePreferences();
  const custom = appearance.isCodeFontSizeCustom;
  const selectedDiffLayout = DIFF_LAYOUT_CHOICES.find(
    (choice) => choice.id === appearance.diffLayout,
  );

  const handleToggleCustom = (enabled: boolean) => {
    setCodeFontSize(enabled ? appearance.codeFontSize : null);
  };

  return (
    <SettingsSection title={gt`Code & Diffs`}>
      <CodeAppearancePreview
        fontSize={appearance.codeFontSize}
        wordBreak={appearance.codeWordBreak}
      />
      <AppearancePreviewSeparator />
      <SettingsSwitchRow
        disabled={!isReady}
        icon="chevron.left.forwardslash.chevron.right"
        label={gt`Custom font size`}
        onValueChange={handleToggleCustom}
        value={custom}
      />
      {custom ? (
        <FontSizeSliderRow
          disabled={!isReady}
          icon="textformat.size"
          label={gt`Font size`}
          max={MAX_CODE_FONT_SIZE}
          min={MIN_CODE_FONT_SIZE}
          onChange={setCodeFontSize}
          step={CODE_FONT_SIZE_STEP}
          value={appearance.codeFontSize}
          valueLabel={gt`${{ size: appearance.codeFontSize }} pt`}
        />
      ) : null}
      <SettingsSwitchRow
        disabled={!isReady}
        icon="text.word.spacing"
        label={gt`Word break`}
        onValueChange={setCodeWordBreak}
        value={appearance.codeWordBreak}
      />
      <Menu
        title={gt`Diff layout`}
        actions={DIFF_LAYOUT_CHOICES.map((choice) => ({
          id: choice.id,
          title: m(choice.label),
          state: choice.id === appearance.diffLayout ? ("on" as const) : ("off" as const),
        }))}
        onPressAction={({ nativeEvent }) => {
          const choice = DIFF_LAYOUT_CHOICES.find((item) => item.id === nativeEvent.event);
          if (choice) setDiffLayout(choice.id);
        }}
      >
        <SettingsRow
          disabled={!isReady}
          icon="square.split.2x1"
          label={gt`Diff layout`}
          valuePosition="trailing"
          value={selectedDiffLayout === undefined ? undefined : m(selectedDiffLayout.label)}
        />
      </Menu>
    </SettingsSection>
  );
}

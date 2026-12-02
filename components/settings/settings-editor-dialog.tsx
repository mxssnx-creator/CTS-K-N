"use client"

import { useState } from "react"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { Label } from "@/components/ui/label"
import { Input } from "@/components/ui/input"
import { Slider } from "@/components/ui/slider"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { X, Save } from "lucide-react"
import type { Settings } from "@/lib/file-storage"
import { useTheme } from "next-themes"

interface SettingsEditorDialogProps {
  isOpen: boolean
  onOpenChange: (open: boolean) => void
  settings: Settings
  onSave: (settings: Settings) => Promise<boolean | void>
  onSettingChange: (key: keyof Settings, value: any) => void
}

export function SettingsEditorDialog({
  isOpen,
  onOpenChange,
  settings,
  onSave,
  onSettingChange,
}: SettingsEditorDialogProps) {
  const [saving, setSaving] = useState(false)
  const [activeSection, setActiveSection] = useState("core")
  const { setTheme } = useTheme()

  const handleSave = async () => {
    setSaving(true)
    try {
      const saved = await onSave(settings)
      if (saved !== false) onOpenChange(false)
    } finally {
      setSaving(false)
    }
  }

  return (
    <Dialog open={isOpen} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-2xl max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2 text-2xl">
            <span>Edit Settings</span>
          </DialogTitle>
          <DialogDescription>
            Configure core trading parameters and system behavior
          </DialogDescription>
        </DialogHeader>

        <Tabs value={activeSection} onValueChange={setActiveSection} className="w-full">
          <TabsList className="grid grid-cols-3 w-full bg-muted/50 p-1">
            <TabsTrigger value="core">Core</TabsTrigger>
            <TabsTrigger value="data">Data</TabsTrigger>
            <TabsTrigger value="system">System</TabsTrigger>
          </TabsList>

          {/* Core Settings */}
          <TabsContent value="core" className="space-y-6 mt-6">
            <Card className="settings-card border-2">
              <CardHeader>
                <CardTitle className="text-lg">Main Engine Configuration</CardTitle>
                <CardDescription>Core trading parameters</CardDescription>
              </CardHeader>
              <CardContent className="space-y-6">
                <div className="space-y-2">
                  <div className="flex items-center justify-between">
                    <Label>Main Engine Interval (ms)</Label>
                    <span className="text-sm font-medium">{settings.mainEngineIntervalMs || 700}ms</span>
                  </div>
                  <Slider
                    min={100}
                    max={5000}
                    step={100}
                    value={[settings.mainEngineIntervalMs || 700]}
                    onValueChange={([value]) => onSettingChange("mainEngineIntervalMs", value)}
                  />
                  <p className="text-xs text-muted-foreground">
                    Time between main engine execution cycles (100ms - 5s)
                  </p>
                </div>
              </CardContent>
            </Card>
          </TabsContent>

          {/* Data Settings */}
          <TabsContent value="data" className="space-y-6 mt-6">
            <Card className="settings-card border-2">
              <CardHeader>
                <CardTitle className="text-lg">Data & Historical Configuration</CardTitle>
                <CardDescription>Market data retrieval settings</CardDescription>
              </CardHeader>
              <CardContent className="space-y-6">
                {/* Hours-based prehistoric range (1-72h, step 1, default 72 / 3 days). */}
                <div className="space-y-2">
                  <div className="flex items-center justify-between">
                    <Label>Hours of Prehistoric Data</Label>
                    <span className="text-sm font-medium">{settings.prehistoric_range_hours ?? 72} h</span>
                  </div>
                  <Slider
                    min={1}
                    max={72}
                    step={1}
                    value={[settings.prehistoric_range_hours ?? 72]}
                    onValueChange={([value]) => onSettingChange("prehistoric_range_hours", value)}
                  />
                  <p className="text-xs text-muted-foreground">
                    Historical candle range loaded on engine start (1-72 hours, default 72 / 3 days)
                  </p>
                </div>

                <div className="space-y-2">
                  <Label htmlFor="main-symbol">Main Symbol</Label>
                  <Input
                    id="main-symbol"
                    value={settings.mainSymbols?.[0] || "BTCUSDT"}
                    onChange={(e) => onSettingChange("mainSymbols", [e.target.value])}
                    placeholder="BTCUSDT"
                  />
                </div>
              </CardContent>
            </Card>
          </TabsContent>

          {/* System Settings */}
          <TabsContent value="system" className="space-y-6 mt-6">
            <Card className="settings-card border-2">
              <CardHeader>
                <CardTitle className="text-lg">System & UI Settings</CardTitle>
                <CardDescription>General system configuration</CardDescription>
              </CardHeader>
              <CardContent className="space-y-6">
                <div className="space-y-2">
                  <Label htmlFor="theme">Theme</Label>
                  <Select value={settings.theme || "blackwhiteblue"} onValueChange={(value) => {
                    onSettingChange("theme", value)
                    setTheme(value)
                  }}>
                    <SelectTrigger id="theme">
                      <SelectValue placeholder="Select theme" />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="light">Light</SelectItem>
                      <SelectItem value="dark">Dark</SelectItem>
                      <SelectItem value="blackwhiteblue">Black / White / Blue</SelectItem>
                      <SelectItem value="white">Clear White</SelectItem>
                      <SelectItem value="grey">Tactical Grey</SelectItem>
                      <SelectItem value="blackwhite">Monochrome</SelectItem>
                      <SelectItem value="whiteactive">Signal Blue</SelectItem>
                      <SelectItem value="auto">Auto</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
              </CardContent>
            </Card>
          </TabsContent>
        </Tabs>

        <div className="flex gap-2 justify-end mt-6 pt-6 border-t">
          <Button
            variant="outline"
            onClick={() => onOpenChange(false)}
            className="gap-2"
          >
            <X className="w-4 h-4" />
            Cancel
          </Button>
          <Button
            onClick={handleSave}
            disabled={saving}
            className="gap-2"
          >
            <Save className="w-4 h-4" />
            {saving ? "Saving..." : "Save Settings"}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  )
}

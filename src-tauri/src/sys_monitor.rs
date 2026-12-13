use nvml_wrapper::enum_wrappers::device::TemperatureSensor;
use nvml_wrapper::Nvml;
use serde::Serialize;
use std::sync::Mutex;
use sysinfo::{Components, System};

pub struct MonitorState {
    sys: Mutex<System>,
    nvml: Mutex<Option<Nvml>>,
}

impl MonitorState {
    pub fn new() -> Self {
        let mut sys = System::new();
        sys.refresh_cpu_usage();
        sys.refresh_memory();
        let nvml = Nvml::init().ok();
        Self {
            sys: Mutex::new(sys),
            nvml: Mutex::new(nvml),
        }
    }

    pub fn collect(&self) -> Result<SystemStats, String> {
        let (cpu_usage, ram_used_gb, ram_total_gb, ram_percent) = {
            let mut sys = self.sys.lock().map_err(|e| e.to_string())?;
            sys.refresh_cpu_usage();
            sys.refresh_memory();

            let cpu = sys.global_cpu_usage().clamp(0.0, 100.0);
            let used_bytes = sys.used_memory() as f64;
            let total_bytes = sys.total_memory() as f64;
            let gb = 1024.0_f64.powi(3);
            let used_gb = round1(used_bytes / gb);
            let total_gb = round1(total_bytes / gb);
            let ram_pct = if total_bytes > 0.0 {
                ((used_bytes / total_bytes) * 100.0).clamp(0.0, 100.0) as f32
            } else {
                0.0
            };
            (cpu, used_gb, total_gb, ram_pct)
        };

        let cpu_temp = read_cpu_temp();

        let (gpu_name, gpu_usage, gpu_temp, vram_used_gb, vram_total_gb) = {
            let mut nvml_guard = self.nvml.lock().map_err(|e| e.to_string())?;
            if let Some(nvml) = nvml_guard.as_mut() {
                if let Ok(device) = nvml.device_by_index(0) {
                    let name = device.name().ok();
                    let usage = device.utilization_rates().ok().map(|u| u.gpu);
                    let temp = device.temperature(TemperatureSensor::Gpu).ok();
                    let (v_used, v_total) = match device.memory_info() {
                        Ok(mem) => {
                            let gb = 1024.0_f64.powi(3);
                            (Some(round1(mem.used as f64 / gb)), Some(round1(mem.total as f64 / gb)))
                        }
                        Err(_) => (None, None),
                    };
                    (name, usage, temp, v_used, v_total)
                } else {
                    (None, None, None, None, None)
                }
            } else {
                (None, None, None, None, None)
            }
        };

        Ok(SystemStats {
            cpu_usage,
            ram_used_gb,
            ram_total_gb,
            ram_percent,
            gpu_name,
            gpu_usage,
            gpu_temp,
            vram_used_gb,
            vram_total_gb,
            cpu_temp,
        })
    }
}

impl Default for MonitorState {
    fn default() -> Self {
        Self::new()
    }
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SystemStats {
    pub cpu_usage: f32,
    pub ram_used_gb: f64,
    pub ram_total_gb: f64,
    pub ram_percent: f32,
    pub gpu_name: Option<String>,
    pub gpu_usage: Option<u32>,
    pub gpu_temp: Option<u32>,
    pub vram_used_gb: Option<f64>,
    pub vram_total_gb: Option<f64>,
    pub cpu_temp: Option<f32>,
}

fn round1(val: f64) -> f64 {
    (val * 10.0).round() / 10.0
}

fn read_cpu_temp() -> Option<f32> {
    let components = Components::new_with_refreshed_list();
    let mut best: Option<f32> = None;
    for comp in &components {
        let Some(temp) = comp.temperature() else {
            continue;
        };
        if !temp.is_finite() || temp <= 0.5 || temp >= 130.0 {
            continue;
        }
        let label = comp.label().to_ascii_lowercase();
        if label.contains("cpu")
            || label.contains("core")
            || label.contains("package")
            || label.contains("tctl")
            || label.contains("tdie")
        {
            best = Some(match best {
                Some(prev) => prev.max(temp),
                None => temp,
            });
        }
    }
    best
}

#[tauri::command]
pub fn get_system_stats(state: tauri::State<'_, MonitorState>) -> Result<SystemStats, String> {
    state.collect()
}

#[cfg(test)]
mod tests {
    use super::MonitorState;

    #[test]
    fn collects_stats_without_panic() {
        let state = MonitorState::new();
        let stats = state.collect().expect("system stats");
        assert!(stats.ram_total_gb > 0.0);
        assert!((0.0..=100.0).contains(&stats.cpu_usage));
    }
}

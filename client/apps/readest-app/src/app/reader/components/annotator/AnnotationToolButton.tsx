import clsx from 'clsx';
import React, { useState } from 'react';

interface AnnotationToolButtonProps {
  showTooltip: boolean;
  tooltipText: string;
  label?: string;
  isVertical?: boolean;
  disabled?: boolean;
  Icon: React.ElementType;
  onClick: () => void;
}

const AnnotationToolButton: React.FC<AnnotationToolButtonProps> = ({
  showTooltip,
  tooltipText,
  label,
  isVertical,
  disabled,
  Icon,
  onClick,
}) => {
  const [buttonClicked, setButtonClicked] = useState(false);
  const handleClick = () => {
    setButtonClicked(true);
    onClick();
  };
  return (
    <div
      className='shrink-0 lg:tooltip lg:tooltip-bottom'
      title={!buttonClicked && showTooltip ? tooltipText : undefined}
    >
      <button
        onPointerDown={label ? event => event.preventDefault() : undefined}
        onClick={handleClick}
        aria-label={tooltipText}
        className={clsx(
          'flex min-h-8 items-center justify-center',
          label
            ? clsx('text-primary gap-1 whitespace-nowrap text-xs font-medium', isVertical ? 'w-8 flex-col py-2' : 'h-8 px-2')
            : 'h-8 w-8 p-0',
          disabled
            ? 'cursor-not-allowed opacity-50'
            : 'not-eink:hover:bg-base-200 eink:hover:border rounded-md',
        )}
        disabled={disabled}
      >
        <Icon />
        {label && <span className={clsx(isVertical && '[writing-mode:vertical-rl]')}>{label}</span>}
      </button>
    </div>
  );
};

export default AnnotationToolButton;
